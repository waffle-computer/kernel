import { encodeBytePath, isDot, isDotDot, parseBytePath, type ParsedBytePath } from "../bytes.js"
import type {
  EntryBoundRoots,
  ExistingTarget,
  MountNode,
  ResolvePolicy,
} from "../engine-helpers.js"
import { Errno, VfsErrnoError, type ErrnoCode } from "../errno.js"
import { ACCESS_EXEC, ACCESS_WRITE, checkInodeAccess } from "../permissions.js"
import {
  compactLinkChainTag,
  followPublishFinalSymlinks,
  type RootedPublishContext,
  type RootedRegistration,
} from "../rooted.js"
import type { AcceptedWritePressure } from "./engine-sync.js"
import { BusyPublication, runPublication, type PublicationTurn } from "./publication.js"
import type {
  BytePath,
  CallerContext,
  CommitReceipt,
  FilesystemDriver,
  InodeId,
  InodeRecord,
  MountId,
} from "../types.js"
import {
  isLocaltimeComponent,
  isVirtualEtcParentRecord,
  type VirtualLocaltimeView,
} from "./virtual-localtime.js"
import { retryVanishedInode } from "../walk-retry.js"
import type { MutationWatchEvent } from "../watch.js"

interface PublishTarget {
  readonly mount: MountNode
  readonly parent: InodeRecord
  readonly leaf: Uint8Array
  readonly trailingSlash: boolean
  readonly linkChainTag: string
}

export interface EnginePublishHost {
  readonly entryBoundRoots: EntryBoundRoots
  requireRootMount(): MountNode
  requireActiveMount(id: MountId): MountNode
  confinedPolicy(
    mount: MountNode,
    rootInode: bigint,
    caller: CallerContext,
    followFinal: boolean,
    absoluteSymlinks: ResolvePolicy["absoluteSymlinks"],
    virtualEtcParent?: boolean,
  ): ResolvePolicy
  unconfinedPolicy(root: MountNode, caller: CallerContext, followFinal: boolean): ResolvePolicy
  resolveExisting(
    rawPath: Uint8Array,
    policy: ResolvePolicy,
    parsed?: ParsedBytePath,
  ): Promise<ExistingTarget>
  resolveParentAndLeaf(rawPath: Uint8Array, policy: ResolvePolicy): Promise<PublishTarget>
  runSerializedMutation<T>(fn: () => Promise<T>): Promise<T>
  hasWritePressure(): boolean
  emitMutationAndInvalidate(
    event: MutationWatchEvent,
    writePressure?: AcceptedWritePressure,
  ): Promise<void>
  emitWatchDurable(driver: FilesystemDriver, receipt: CommitReceipt): Promise<void>
  virtualLocaltime(): VirtualLocaltimeView
  isVirtualLocaltimeSlot(mountId: MountId, parentIno: InodeId, leaf: Uint8Array): Promise<boolean>
}

export interface PathPublishInspectOptions {
  readonly caller: CallerContext
  readonly followFinalSymlink: boolean
  readonly directoryErrno?: ErrnoCode
}

export interface PathPublishOptions extends PathPublishInspectOptions {
  readonly requireParentWrite?: boolean
  readonly mapResolveError?: (error: unknown) => never
}

/** Execute an atomic rooted publish/retire operation inside the serialized mutation queue. */
export function runRootedPublishOp<T>(
  host: EnginePublishHost,
  reg: RootedRegistration,
  path: BytePath | (() => Promise<Uint8Array>),
  options: { readonly followFinalSymlink: boolean; readonly requireParentWrite?: boolean },
  fn: (ctx: RootedPublishContext) => Promise<T>,
): Promise<T> {
  const apply = async (turn: PublicationTurn) => {
    await reg.assertLive()
    const mount = host.requireActiveMount(reg.mountId)
    if (mount.flags.readOnly) throw new VfsErrnoError(Errno.EROFS, "Mount is read-only")
    const policy = host.confinedPolicy(
      mount,
      reg.rootInode,
      reg.caller,
      true,
      reg.absoluteSymlinks,
      reg.virtualEtcParent,
    )
    const raw = typeof path === "function" ? await path() : encodeBytePath(path)
    const initial = await host.resolveParentAndLeaf(raw, policy)
    const target = options.followFinalSymlink
      ? await followPublishFinalSymlinks(
          { ...initial, driver: initial.mount.driver },
          reg.caller,
          reg.absoluteSymlinks,
          async (cur, nextPath) => {
            const res = await host.resolveParentAndLeaf(nextPath, {
              ...policy,
              startMount: cur.mount,
              startDir: cur.parent.ino,
              startVirtualEtcParent: isVirtualEtcParentRecord(cur.parent),
            })
            return { ...res, driver: res.mount.driver }
          },
          virtualLocaltimeReader(host),
        )
      : initial
    if (isVirtualEtcParentRecord(target.parent)) {
      throw new VfsErrnoError(Errno.ENOENT, "Physical /etc directory does not exist")
    }
    if (options.requireParentWrite !== false) {
      checkInodeAccess(reg.caller, target.parent, ACCESS_WRITE | ACCESS_EXEC, target.mount.flags)
    }
    return executePublishCallback(host, turn, target, fn)
  }
  return runPublication(
    (turn) => host.runSerializedMutation(() => apply(turn)),
    (receipt) => host.emitWatchDurable(reg.driver, receipt),
  )
}

/**
 * Read-only namespace walk matching `runPathPublishOp` so host whole-file callers can choose a
 * staging driver before entering the serialized mutation queue.
 */
export async function inspectPathPublishOp(
  host: EnginePublishHost,
  path: BytePath,
  options: PathPublishInspectOptions,
): Promise<{
  readonly mountId: MountId
  readonly driver: FilesystemDriver
  readonly readOnly: boolean
  readonly trailingSlash: boolean
}> {
  const raw = encodeBytePath(path)
  const target = await retryVanishedInode(() =>
    resolvePathPublishTarget(
      host,
      raw,
      options.caller,
      options.followFinalSymlink,
      options.directoryErrno ?? Errno.EISDIR,
    ),
  )
  return {
    mountId: target.mount.id,
    driver: target.mount.driver,
    readOnly: target.mount.flags.readOnly,
    trailingSlash: target.trailingSlash,
  }
}

/**
 * Execute an atomic host-namespace publish inside the serialized mutation queue. Every turn
 * rewalks `path` from `/` across active mounts so re-entry after a yield sees the live path.
 */
export function runPathPublishOp<T>(
  host: EnginePublishHost,
  path: BytePath,
  options: PathPublishOptions,
  fn: (ctx: RootedPublishContext) => Promise<T>,
): Promise<T> {
  const raw = encodeBytePath(path)
  let notifyDriver: FilesystemDriver | undefined
  const apply = async (turn: PublicationTurn) => {
    const target = await resolvePathPublishTarget(
      host,
      raw,
      options.caller,
      options.followFinalSymlink,
      options.directoryErrno ?? Errno.EISDIR,
    ).catch((error: unknown) => {
      if (options.mapResolveError) options.mapResolveError(error)
      throw error
    })
    if (target.mount.flags.readOnly) throw new VfsErrnoError(Errno.EROFS, "Mount is read-only")
    if (options.requireParentWrite !== false && !isVirtualEtcParentRecord(target.parent)) {
      checkInodeAccess(
        options.caller,
        target.parent,
        ACCESS_WRITE | ACCESS_EXEC,
        target.mount.flags,
      )
    }
    notifyDriver = target.mount.driver
    return executePublishCallback(host, turn, target, fn)
  }
  return runPublication(
    (turn) => host.runSerializedMutation(() => apply(turn)),
    (receipt) => (notifyDriver ? host.emitWatchDurable(notifyDriver, receipt) : Promise.resolve()),
  )
}

async function resolvePathPublishTarget(
  host: EnginePublishHost,
  raw: Uint8Array,
  caller: CallerContext,
  followFinalSymlink: boolean,
  directoryErrno: ErrnoCode,
): Promise<PublishTarget> {
  const rootMount = host.requireRootMount()
  const policy = host.unconfinedPolicy(rootMount, caller, false)
  const initial = await resolveUnconfinedLeaf(host, raw, policy, directoryErrno)
  if (!followFinalSymlink) return initial
  return followPublishFinalSymlinks(
    { ...initial, driver: initial.mount.driver },
    caller,
    "in-root",
    async (cur, nextPath) => {
      const nextPolicy: ResolvePolicy = {
        ...policy,
        startMount: cur.mount,
        startDir: cur.parent.ino,
        startVirtualEtcParent: isVirtualEtcParentRecord(cur.parent),
      }
      const next = await resolveUnconfinedLeaf(host, nextPath, nextPolicy, Errno.EISDIR)
      return {
        ...next,
        driver: next.mount.driver,
        trailingSlash: cur.trailingSlash || next.trailingSlash,
      }
    },
    virtualLocaltimeReader(host),
  )
}

function virtualLocaltimeReader(host: EnginePublishHost) {
  return async (cur: PublishTarget) => {
    const isVirtual = isVirtualEtcParentRecord(cur.parent)
      ? isLocaltimeComponent(cur.leaf)
      : await host.isVirtualLocaltimeSlot(cur.mount.id, cur.parent.ino, cur.leaf)
    if (!isVirtual) return undefined
    const view = host.virtualLocaltime()
    return { target: view.readlink().target, entryVersion: view.entryVersion }
  }
}

async function resolveUnconfinedLeaf(
  host: EnginePublishHost,
  raw: Uint8Array,
  policy: ResolvePolicy,
  directoryErrno: ErrnoCode,
): Promise<PublishTarget> {
  const parsed = parseBytePath(raw)
  const last = parsed.components[parsed.components.length - 1]
  if (!last || isDot(last) || isDotDot(last)) {
    await host.resolveExisting(raw, { ...policy, followFinal: true }, parsed)
    throw new VfsErrnoError(directoryErrno, "Target path is a directory")
  }
  return host.resolveParentAndLeaf(raw, policy)
}

async function executePublishCallback<T>(
  host: EnginePublishHost,
  turn: PublicationTurn,
  target: PublishTarget,
  fn: (ctx: RootedPublishContext) => Promise<T>,
): Promise<T> {
  const compactChain = compactLinkChainTag(target.linkChainTag)
  const result = await fn({
    turn,
    mountId: target.mount.id,
    driver: target.mount.driver,
    parent: target.parent,
    leaf: target.leaf,
    trailingSlash: target.trailingSlash,
    linkChainTag: compactChain,
    isVirtualLocaltimeSlot: () =>
      isVirtualEtcParentRecord(target.parent)
        ? Promise.resolve(isLocaltimeComponent(target.leaf))
        : host.isVirtualLocaltimeSlot(target.mount.id, target.parent.ino, target.leaf),
    assertVirtualLocaltimeVersion: (expected) =>
      host.virtualLocaltime().assertVersionMatches(expected, compactChain),
    virtualLocaltimeSize: () => BigInt(host.virtualLocaltime().targetBytes.byteLength),
    hasWritePressure: () => host.hasWritePressure(),
    emitMutation: (kind, entryKind, inode, file, mutation, parentInode, name, writePressure) =>
      host.emitMutationAndInvalidate(
        {
          mountId: target.mount.id,
          driver: target.mount.driver,
          mutation,
          kind,
          entryKind,
          file,
          inode,
          parentInode,
          name,
        },
        writePressure,
      ),
  }).catch((error: unknown) => {
    if (error instanceof BusyPublication) throw error
    // It may have changed its target before it failed, without reporting that. A volume that
    // took more than this back says so through `onRollback`.
    host.entryBoundRoots.noteChange({
      driver: target.mount.driver,
      parentInode: target.parent.ino,
      name: target.leaf,
    })
    throw error
  })
  await host.entryBoundRoots.check(target.mount.driver)
  return result
}
