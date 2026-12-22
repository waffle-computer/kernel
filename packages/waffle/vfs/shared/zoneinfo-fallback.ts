import { NodeKinds } from "../../core/node-kinds.js"
import { bytesEqual, encodeBytePath, isDot, joinPathComponents } from "../bytes.js"
import {
  createMountNode,
  type DriverAttachment,
  type ExistingTarget,
  isServedZoneinfoMount,
  type MountNode,
  type ResolvePolicy,
} from "../engine-helpers.js"
import { isVfsErrnoError } from "../errno.js"
import { DriverKind, type CallerContext, type FilesystemDriver, type InodeId } from "../types.js"
import { ZONEINFOFS_MOUNT_FLAGS } from "./zoneinfofs.js"

const ZONEINFO_COMPONENTS: readonly Uint8Array[] = ["usr", "share", "zoneinfo"].map((name) =>
  encodeBytePath(name),
)
const ZONEINFO_PATH = joinPathComponents(ZONEINFO_COMPONENTS, true)
const ZONEINFO_PARENT_PATH = joinPathComponents(ZONEINFO_COMPONENTS.slice(0, -1), true)

/** Engine hooks needed to serve time zone data where the volume has none. */
export interface ZoneinfoFallbackBridge {
  readonly rootMount: MountNode | undefined
  /** The engine's own zone data, attached to no directory. Undefined if it serves none. */
  servedZoneinfo(): MountNode | undefined
  /** Resolves an absolute path without either virtual lookup, so it is safe inside a walk. */
  resolvePhysical(rawPath: Uint8Array, caller?: CallerContext): Promise<ExistingTarget>
  /**
   * The walk reached a directory that is not the canonical one. A link repointed since then looks
   * the same, so the first report restarts the walk by throwing, and a later one returns.
   */
  recheckAncestor(): void
}

/**
 * The mount behind the `/usr/share/zoneinfo` fallback. It has a path but covers no directory, so
 * serving it writes nothing to the root volume and never pins `/usr` or what `/usr` links to.
 */
export function createServedZoneinfoMount(
  mountKey: number,
  driver: FilesystemDriver,
  retainDriver: (driver: FilesystemDriver) => DriverAttachment,
): MountNode {
  return createMountNode({
    id: `mnt-${mountKey}`,
    mountKey,
    type: DriverKind.ZONEINFOFS,
    driverRef: retainDriver(driver),
    rootInode: driver.rootInode,
    retainsRootInode: false,
    flags: ZONEINFOFS_MOUNT_FLAGS,
    mountPath: ZONEINFO_PATH,
    parentMount: undefined,
    coveredInode: undefined,
  })
}

/**
 * Matches a missing `component` and the names queued after it against `/usr/share/zoneinfo`.
 * `depth` counts the components that exist; `consumed` is how much of `queue` the match used.
 */
function matchZoneinfoPath(
  component: Uint8Array,
  queue: readonly Uint8Array[],
): { readonly depth: number; readonly consumed: number } | undefined {
  const depth = ZONEINFO_COMPONENTS.findIndex((name) => bytesEqual(component, name))
  if (depth < 0) return undefined
  let consumed = 0
  for (const expected of ZONEINFO_COMPONENTS.slice(depth + 1)) {
    while (consumed < queue.length && isDot(queue[consumed]!)) consumed += 1
    const next = queue[consumed]
    if (next === undefined || !bytesEqual(next, expected)) return undefined
    consumed += 1
  }
  return { depth, consumed }
}

/** True iff `(mount, ino)` is the directory the first `depth` zoneinfo components name. */
async function isZoneinfoAncestor(
  bridge: ZoneinfoFallbackBridge,
  root: MountNode,
  depth: number,
  mount: MountNode,
  ino: InodeId,
): Promise<boolean> {
  if (depth === 0) return mount.id === root.id && ino === root.rootInode
  try {
    const path = joinPathComponents(ZONEINFO_COMPONENTS.slice(0, depth), true)
    const ancestor = await bridge.resolvePhysical(path)
    return ancestor.mount.id === mount.id && ancestor.inode.ino === ino
  } catch (err) {
    if (isVfsErrnoError(err)) return false
    throw err
  }
}

/**
 * Serves `/usr/share/zoneinfo` when a walk finds no such entry in the volume, dropping the names it
 * matched from `queue`. A physical entry always wins, a walk that creates directories creates real
 * ones, and a view confined to one mount sees only that mount.
 */
export async function serveMissingZoneinfo(
  bridge: ZoneinfoFallbackBridge,
  mount: MountNode,
  dir: InodeId,
  component: Uint8Array,
  queue: Uint8Array[],
  policy: ResolvePolicy,
): Promise<ExistingTarget | undefined> {
  if (policy.attachedOnly || policy.confineToMount) return undefined
  if (policy.dryRunCreateDirs || policy.createMissingDirsMode !== undefined) return undefined
  const match = matchZoneinfoPath(component, queue)
  const root = bridge.rootMount
  if (!match || !root) return undefined
  if (!(await isZoneinfoAncestor(bridge, root, match.depth, mount, dir))) {
    if (match.depth > 0) bridge.recheckAncestor()
    return undefined
  }
  const served = bridge.servedZoneinfo()
  if (!served) return undefined
  queue.splice(0, match.consumed)
  policy.onMountVisit?.(served.driver.kind)
  return {
    kind: "existing",
    mount: served,
    inode: await served.driver.getattr(policy.caller, served.rootInode),
    entryVersion: `mount:${served.id}:${served.rootInode.toString(16)}`,
    linkChainTag: "",
    trailingSlash: false,
  }
}

/**
 * The parent of the served directory: the volume's `/usr/share`, ENOENT while it has none.
 * Undefined for any other directory, and for a walk that `..` may not take out of its start.
 */
export async function servedZoneinfoParent(
  bridge: ZoneinfoFallbackBridge,
  mount: MountNode,
  dir: InodeId,
  policy: ResolvePolicy,
): Promise<ExistingTarget | undefined> {
  if (dir !== mount.rootInode || !isServedZoneinfoMount(mount)) return undefined
  if (policy.confineToMount || policy.rejectDotDotEscape || !bridge.rootMount) return undefined
  const parent = await bridge.resolvePhysical(ZONEINFO_PARENT_PATH, policy.caller)
  return parent.inode.kind === NodeKinds.DIRECTORY ? parent : undefined
}
