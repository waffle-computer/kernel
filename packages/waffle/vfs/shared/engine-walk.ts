import { NodeKinds } from "../../core/node-kinds.js"
import {
  encodeBytePath,
  isDot,
  isDotDot,
  joinPathComponents,
  parseBytePath,
  validateEntryName,
  type ParsedBytePath,
} from "../bytes.js"
import {
  applySymlinkTarget,
  assertDirectoryCreatable,
  computeEntryVersionForDir,
  createIntermediateDirectory,
  rejectMagicSymlink,
  stepMountDotDot,
  traverseMountedChildren,
  walkVirtualDirectory,
  type ExistingTarget,
  type MountNode,
  type ResolvePolicy,
  type UnifiedResolveResult,
  type WalkPosition,
  type WalkStop,
} from "../engine-helpers.js"
import { Errno, isVfsErrnoError, VfsErrnoError } from "../errno.js"
import { ACCESS_EXEC, checkInodeAccess } from "../permissions.js"
import { compactLinkChainTag } from "../rooted.js"
import {
  ROOT_CALLER,
  SYMLOOP_MAX,
  type InodeId,
  type InodeRecord,
  type LookupResult,
} from "../types.js"
import { useWalkedInode } from "../walk-retry.js"
import type { MutationWatchEvent } from "../watch.js"
import {
  serveMissingZoneinfo,
  servedZoneinfoParent,
  type ZoneinfoFallbackBridge,
} from "./zoneinfo-fallback.js"
import {
  VIRTUAL_ETC_NAME_BYTES,
  VIRTUAL_ETC_PATH,
  isEtcComponent,
  isLocaltimeComponent,
  isVirtualEtcParentRecord,
  isVirtualLocaltimeRecord,
  matchMissingEtcLocaltime,
  virtualEtcParentRecord,
  type VirtualLocaltimeView,
} from "./virtual-localtime.js"

/** Minimal engine hooks needed to match `/etc` and resolve missing `/etc/localtime`. */
export interface VirtualLocaltimeEngineBridge {
  readonly rootMount: MountNode | undefined
  readonly view: VirtualLocaltimeView
  resolveExisting(rawPath: Uint8Array, policy: ResolvePolicy): Promise<ExistingTarget>
  /** Resolves an absolute path without either virtual lookup, so it is safe inside a walk. */
  resolvePhysical(rawPath: Uint8Array): Promise<ExistingTarget>
}

/** True iff `(mount, ino)` is the active root's live physical `/etc` directory. */
export async function isPhysicalEtcDirectory(
  bridge: VirtualLocaltimeEngineBridge,
  mount: MountNode,
  ino: InodeId,
): Promise<boolean> {
  const root = bridge.rootMount
  if (!root) return false
  const etcEntry = await root.driver.lookup(ROOT_CALLER, root.rootInode, VIRTUAL_ETC_NAME_BYTES)
  if (!etcEntry) return false
  if (etcEntry.inode.kind === NodeKinds.DIRECTORY) {
    const crossed = await traverseMountedChildren(
      root,
      etcEntry.inode,
      etcEntry.entryVersion,
      ROOT_CALLER,
      false,
    )
    return crossed.mount.id === mount.id && crossed.inode.ino === ino
  }
  if (etcEntry.inode.kind !== NodeKinds.SYMLINK) return false
  try {
    const resolved = await bridge.resolvePhysical(encodeBytePath(VIRTUAL_ETC_PATH))
    return (
      resolved.inode.kind === NodeKinds.DIRECTORY &&
      resolved.mount.id === mount.id &&
      resolved.inode.ino === ino
    )
  } catch (err) {
    if (isVfsErrnoError(err)) return false
    throw err
  }
}

function virtualLocaltimeLookupResult(
  bridge: VirtualLocaltimeEngineBridge,
  curMount: MountNode,
  creatingDirs: boolean,
): LookupResult {
  if (creatingDirs) {
    throw new VfsErrnoError(Errno.EEXIST, "Component exists and is not a directory")
  }
  return {
    inode: bridge.view.inodeRecord(curMount.driver.devId),
    entryVersion: bridge.view.entryVersion,
  }
}

/** Resolves virtual `/etc/localtime` on a lookup miss inside `VfsEngine` path walks. */
async function tryResolveMissingVirtualLocaltime(
  bridge: VirtualLocaltimeEngineBridge,
  curMount: MountNode,
  curRecord: InodeRecord,
  comp: Uint8Array,
  rest: Uint8Array[],
  policy: ResolvePolicy,
): Promise<LookupResult | undefined> {
  if (policy.disableVirtualLocaltime) return undefined
  const creatingDirs =
    (policy.dryRunCreateDirs ?? false) || policy.createMissingDirsMode !== undefined
  if (isVirtualEtcParentRecord(curRecord)) {
    if (!isLocaltimeComponent(comp)) return undefined
    return virtualLocaltimeLookupResult(bridge, curMount, creatingDirs)
  }
  if (
    isLocaltimeComponent(comp) &&
    (await isPhysicalEtcDirectory(bridge, curMount, curRecord.ino))
  ) {
    return virtualLocaltimeLookupResult(bridge, curMount, creatingDirs)
  }
  const root = bridge.rootMount
  if (
    !root ||
    curMount.id !== root.id ||
    curRecord.ino !== root.rootInode ||
    !isEtcComponent(comp)
  ) {
    return undefined
  }
  const localtimeIdx = matchMissingEtcLocaltime(rest)
  if (localtimeIdx < 0) return undefined
  const result = virtualLocaltimeLookupResult(bridge, curMount, creatingDirs)
  rest.length = localtimeIdx
  return result
}

/** Resolves the virtual `/etc` parent sentinel for bare-root mutations on `/etc/localtime`. */
export async function resolveMissingEtcParentForLocaltime(
  bridge: VirtualLocaltimeEngineBridge,
  leaf: Uint8Array,
  parentComps: readonly Uint8Array[],
  parsedAbsolute: boolean,
  policy: ResolvePolicy,
): Promise<{ readonly mount: MountNode; readonly parent: InodeRecord } | undefined> {
  if (!isLocaltimeComponent(leaf)) return undefined
  const root = bridge.rootMount
  if (!root) return undefined
  let end = parentComps.length
  while (end > 0 && isDot(parentComps[end - 1]!)) end -= 1
  if (end === 0 || !isEtcComponent(parentComps[end - 1]!)) return undefined
  const prefix = parentComps.slice(0, end - 1)
  if (!(await resolvePrefixToRoot(bridge, prefix, parsedAbsolute, policy, root))) return undefined
  const rootRec = await root.driver.getattr(policy.caller, root.rootInode)
  checkInodeAccess(policy.caller, rootRec, ACCESS_EXEC, root.flags)
  if (await root.driver.lookup(policy.caller, root.rootInode, VIRTUAL_ETC_NAME_BYTES)) {
    return undefined
  }
  return { mount: root, parent: virtualEtcParentRecord(root.driver.devId) }
}

async function resolvePrefixToRoot(
  bridge: VirtualLocaltimeEngineBridge,
  prefix: readonly Uint8Array[],
  parsedAbsolute: boolean,
  policy: ResolvePolicy,
  root: MountNode,
): Promise<boolean> {
  if (prefix.length === 0) {
    const startMount = parsedAbsolute ? policy.rootMount : policy.startMount
    const startDir = parsedAbsolute ? policy.rootDir : policy.startDir
    return startMount.id === root.id && startDir === root.rootInode
  }
  try {
    const target = await bridge.resolveExisting(joinPathComponents(prefix, parsedAbsolute), {
      ...policy,
      followFinal: true,
    })
    return target.mount.id === root.id && target.inode.ino === root.rootInode
  } catch (err) {
    if (isVfsErrnoError(err)) return false
    throw err
  }
}

const MissingOutcomeKind = {
  RESULT: "result",
  DRY_RUN: "dry-run",
  CREATED: "created",
} as const

/** Engine hooks required by the canonical pathname walker. */
export interface EngineWalkHost {
  readonly virtualLocaltimeBridge: VirtualLocaltimeEngineBridge
  readonly zoneinfoBridge: ZoneinfoFallbackBridge
  emitMutationAndInvalidate(event: MutationWatchEvent): Promise<void>
}

/** Single-attempt canonical pathname walk across mounts and the virtual time zone entries. */
export async function resolveUnifiedOnceOp(
  host: EngineWalkHost,
  rawPath: Uint8Array,
  policy: ResolvePolicy,
  prepared?: ParsedBytePath,
): Promise<UnifiedResolveResult> {
  const parsed = prepared ?? parseBytePath(rawPath)
  if (policy.expanded) policy.expanded.count += parsed.components.length
  const curMount = parsed.absolute ? policy.rootMount : policy.startMount
  policy.onMountVisit?.(curMount.driver.kind)
  policy.trail?.startAt(parsed.absolute)
  if (policy.followed) policy.followed.length = 0
  const curInode = parsed.absolute ? policy.rootDir : policy.startDir
  const startVirtualEtc = parsed.absolute
    ? policy.rootVirtualEtcParent === true
    : policy.startVirtualEtcParent === true
  const curRecord = startVirtualEtc
    ? virtualEtcParentRecord(curMount.driver.devId)
    : await curMount.driver.getattr(policy.caller, curInode)
  const curEntryVersion = startVirtualEtc
    ? "virtual:etc:parent"
    : await computeEntryVersionForDir(curMount, curInode, policy.caller)
  const start: WalkPosition = {
    mount: curMount,
    dir: curInode,
    rest: parsed.components.toReversed(),
    trailingSlash: parsed.trailingSlash,
    symlinksFollowed: 0,
    viaVirtualLocaltime: false,
  }
  return walkComponents(host, start, curRecord, curEntryVersion, policy)
}

/**
 * Goes on from where a walk ended, with the missing name first. It uses `stop` up, so a walk that
 * has to start over starts from its path. A `dir` that has gone since is a reason to.
 */
export async function continueUnifiedOnceOp(
  host: EngineWalkHost,
  stop: WalkStop,
  policy: ResolvePolicy,
): Promise<UnifiedResolveResult> {
  const { mount, dir, name, rest } = stop
  rest.push(name)
  const record = await useWalkedInode(mount.driver.getattr(policy.caller, dir))
  const entryVersion = await computeEntryVersionForDir(mount, dir, policy.caller)
  return walkComponents(host, stop, record, entryVersion, policy)
}

async function walkComponents(
  host: EngineWalkHost,
  start: WalkPosition,
  startRecord: InodeRecord,
  startEntryVersion: string,
  policy: ResolvePolicy,
): Promise<UnifiedResolveResult> {
  const { rest } = start
  let curMount = start.mount
  let curInode = start.dir
  let curRecord = startRecord
  let curEntryVersion = startEntryVersion
  let requireFinalDir = start.trailingSlash
  let symlinksFollowed = start.symlinksFollowed
  let viaVirtualLocaltime = start.viaVirtualLocaltime
  let linkChainTag = ""
  let virtualDepth = 0
  let missing: Extract<UnifiedResolveResult, { kind: "missing" }> | undefined

  while (rest.length > 0) {
    const comp = rest.pop()!
    if (virtualDepth > 0) {
      virtualDepth = walkVirtualDirectory(comp, virtualDepth)
      continue
    }
    if (curRecord.kind !== NodeKinds.DIRECTORY) {
      throw new VfsErrnoError(Errno.ENOTDIR, "Path component parent is not a directory")
    }
    checkInodeAccess(policy.caller, curRecord, ACCESS_EXEC, curMount.flags)
    if (isDot(comp)) continue
    if (isDotDot(comp)) {
      const climbed = await stepWalkDotDot(host, curMount, curRecord, policy)
      if (climbed.mount !== curMount || climbed.inode !== curInode) policy.trail?.climb()
      curMount = climbed.mount
      curInode = climbed.inode
      curRecord = climbed.record
      curEntryVersion = climbed.entryVersion
      continue
    }

    const physicalFound = isVirtualEtcParentRecord(curRecord)
      ? undefined
      : await curMount.driver.lookup(policy.caller, curInode, comp)
    const found =
      physicalFound ??
      (await tryResolveMissingVirtualLocaltime(
        host.virtualLocaltimeBridge,
        curMount,
        curRecord,
        comp,
        rest,
        policy,
      ))
    const served = found
      ? undefined
      : await serveMissingZoneinfo(host.zoneinfoBridge, curMount, curInode, comp, rest, policy)
    if (served) {
      curMount = served.mount
      curInode = served.inode.ino
      curRecord = served.inode
      curEntryVersion = served.entryVersion
      continue
    }
    const isFinalStep = rest.length === 0
    if (!found) {
      const outcome = await handleMissingWalkComponent(
        host,
        {
          mount: curMount,
          dir: curInode,
          name: comp,
          rest,
          trailingSlash: requireFinalDir,
          symlinksFollowed,
          viaVirtualLocaltime,
        },
        curRecord,
        linkChainTag,
        policy,
      )
      if (outcome.kind === MissingOutcomeKind.RESULT) return outcome.result
      if (outcome.kind === MissingOutcomeKind.DRY_RUN) {
        missing = outcome.missing
        virtualDepth = 1
        continue
      }
      curInode = outcome.inode.ino
      curRecord = outcome.inode
      curEntryVersion = outcome.entryVersion
      continue
    }

    if (
      found.inode.kind === NodeKinds.SYMLINK &&
      (!isFinalStep || policy.followFinal || requireFinalDir)
    ) {
      symlinksFollowed++
      if (symlinksFollowed > SYMLOOP_MAX) {
        throw new VfsErrnoError(Errno.ELOOP, "Too many levels of symbolic links")
      }
      if (isVirtualLocaltimeRecord(found.inode)) viaVirtualLocaltime = true
      linkChainTag += `>${found.entryVersion}`
      const stepped = await followSymlinkStep(
        host,
        curMount,
        curInode,
        found.inode,
        isFinalStep,
        rest,
        policy,
      )
      curMount = stepped.mount
      policy.onMountVisit?.(curMount.driver.kind)
      curInode = stepped.inode
      curRecord = stepped.record
      curEntryVersion = stepped.entryVersion
      if (stepped.requireDir) requireFinalDir = true
      continue
    }

    const isVirtual = isVirtualLocaltimeRecord(found.inode)
    const crossed = isVirtual
      ? { mount: curMount, inode: found.inode, entryVersion: found.entryVersion }
      : await traverseMountedChildren(
          curMount,
          found.inode,
          found.entryVersion,
          policy.caller,
          policy.confineToMount,
          policy.onMountVisit,
        )
    policy.trail?.enter(comp)
    finalizeWalkStep(curMount, curInode, comp, crossed.inode, isFinalStep, isVirtual, policy)
    curMount = crossed.mount
    curInode = crossed.inode.ino
    curRecord = crossed.inode
    curEntryVersion = crossed.entryVersion
  }

  if (virtualDepth > 0) return missing!
  if (requireFinalDir && curRecord.kind !== NodeKinds.DIRECTORY) {
    throw new VfsErrnoError(Errno.ENOTDIR, "Trailing slash requires a directory")
  }
  return {
    kind: "existing",
    mount: curMount,
    inode: curRecord,
    entryVersion: `${curEntryVersion}${compactLinkChainTag(linkChainTag)}`,
    linkChainTag,
    trailingSlash: requireFinalDir,
  }
}

async function handleMissingWalkComponent(
  host: EngineWalkHost,
  stop: WalkStop,
  curRecord: InodeRecord,
  linkChainTag: string,
  policy: ResolvePolicy,
): Promise<
  | { readonly kind: typeof MissingOutcomeKind.RESULT; readonly result: UnifiedResolveResult }
  | {
      readonly kind: typeof MissingOutcomeKind.DRY_RUN
      readonly missing: Extract<UnifiedResolveResult, { kind: "missing" }>
    }
  | {
      readonly kind: typeof MissingOutcomeKind.CREATED
      readonly inode: InodeRecord
      readonly entryVersion: string
    }
> {
  const { mount: curMount, name: comp, trailingSlash } = stop
  if (policy.dryRunCreateDirs) {
    assertDirectoryCreatable(policy.caller, curRecord, comp, curMount.flags)
    return {
      kind: MissingOutcomeKind.DRY_RUN,
      missing: {
        kind: "missing",
        mount: curMount,
        parent: curRecord,
        leaf: comp,
        linkChainTag,
        trailingSlash,
      },
    }
  }
  if (policy.createMissingDirsMode !== undefined) {
    const created = await createIntermediateDirectory({
      mountId: curMount.id,
      driver: curMount.driver,
      flags: curMount.flags,
      parent: curRecord,
      name: comp,
      mode: policy.createMissingDirsMode,
      caller: policy.caller,
      emitMutation: (ev) => host.emitMutationAndInvalidate(ev),
    })
    return {
      kind: MissingOutcomeKind.CREATED,
      inode: created.inode,
      entryVersion: created.entryVersion,
    }
  }
  policy.onMissing?.(stop)
  if (stop.rest.length === 0 && policy.allowMissingLeaf) {
    validateEntryName(comp)
    policy.trail?.enter(comp)
    return {
      kind: MissingOutcomeKind.RESULT,
      result: {
        kind: "missing",
        mount: curMount,
        parent: curRecord,
        leaf: comp,
        linkChainTag,
        trailingSlash,
      },
    }
  }
  throw new VfsErrnoError(Errno.ENOENT, "Path does not exist")
}

async function followSymlinkStep(
  host: EngineWalkHost,
  curMount: MountNode,
  curDir: InodeId,
  symlinkInode: InodeRecord,
  isLast: boolean,
  rest: Uint8Array[],
  policy: ResolvePolicy,
): Promise<{
  readonly mount: MountNode
  readonly inode: InodeId
  readonly record: InodeRecord
  readonly entryVersion: string
  readonly requireDir: boolean
}> {
  const link = isVirtualLocaltimeRecord(symlinkInode)
    ? host.virtualLocaltimeBridge.view.readlink()
    : await useWalkedInode(curMount.driver.readlink(policy.caller, symlinkInode.ino))
  if (link.magicLink) rejectMagicSymlink(policy)
  const namesBefore = rest.length
  const { nextMount, nextInode, absolute, trailingSlash } = applySymlinkTarget(
    link.target,
    curMount,
    curDir,
    policy.rootMount,
    policy.rootDir,
    policy.absoluteSymlinks,
    rest,
  )
  if (absolute) policy.trail?.startAt(true)
  policy.followed?.push({ target: link.target, left: namesBefore })
  if (policy.expanded) policy.expanded.count += rest.length - namesBefore
  const record = await nextMount.driver.getattr(policy.caller, nextInode)
  const entryVersion = await computeEntryVersionForDir(nextMount, nextInode, policy.caller)
  return {
    mount: nextMount,
    inode: nextInode,
    record,
    entryVersion,
    requireDir: isLast && trailingSlash,
  }
}

async function stepWalkDotDot(
  host: EngineWalkHost,
  curMount: MountNode,
  curRecord: InodeRecord,
  policy: ResolvePolicy,
) {
  if (isVirtualEtcParentRecord(curRecord)) {
    throw new VfsErrnoError(Errno.ENOENT, "Path does not exist")
  }
  const share = await servedZoneinfoParent(host.zoneinfoBridge, curMount, curRecord.ino, policy)
  if (share) {
    policy.onMountVisit?.(share.mount.driver.kind)
    return {
      mount: share.mount,
      inode: share.inode.ino,
      record: share.inode,
      entryVersion: share.entryVersion,
    }
  }
  const climbed = await stepMountDotDot(
    curMount,
    curRecord.ino,
    policy.rootMount,
    policy.rootDir,
    policy.caller,
    policy.confineToMount,
    policy.rejectDotDotEscape,
  )
  policy.onMountVisit?.(climbed.mount.driver.kind)
  const record = await climbed.mount.driver.getattr(policy.caller, climbed.inode)
  const entryVersion = await computeEntryVersionForDir(climbed.mount, climbed.inode, policy.caller)
  return { mount: climbed.mount, inode: climbed.inode, record, entryVersion }
}

function finalizeWalkStep(
  curMount: MountNode,
  curInode: InodeId,
  comp: Uint8Array,
  crossedInode: InodeRecord,
  isFinalStep: boolean,
  isVirtual: boolean,
  policy: ResolvePolicy,
): void {
  if (
    (policy.createMissingDirsMode !== undefined || policy.checkDirectoryComponents) &&
    crossedInode.kind !== NodeKinds.DIRECTORY
  ) {
    throw new VfsErrnoError(Errno.EEXIST, "Component exists and is not a directory")
  }
  if (isFinalStep && !isVirtual) policy.onFinalParent?.(curMount, curInode, comp)
}
