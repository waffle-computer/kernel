import {
  type DescriptorTable,
  type OpenDescription,
  descriptorKernelFd,
  isKernelSocket,
  descriptorSlotAccess,
  descriptorSlotIncarnation,
  descriptorSlotDescId,
  type Descriptor,
} from "../../core/descriptors.js"
import { EBADF, ESTALE } from "../../core/control/errno.js"
import { leftHandler } from "../../core/control/handler-error.js"
import type { SourceSlot } from "../../core/fd-numbering.js"
import { FilesystemError } from "../../core/filesystem.js"
import type { StageContextRequest, StageFileAction } from "../../vfs/kernel/process-table.js"
import {
  MapConstructor,
  SetConstructor,
  arrayAppend,
  isInstance,
  mapDelete,
  mapForEach,
  mapGet,
  mapHas,
  mapSet,
  objectHasOwn,
  rethrowStackExhaustion,
  setAdd,
  setHas,
} from "../intrinsics.ts"
import {
  ProcessErrno,
  ProcessError,
  checkedProcessKind,
  checkedSpawnAttributes,
  snapshotSpawnWorker,
  type JobLifetime,
  type SpawnRequest,
} from "../types.js"
import type {
  WorkerDescriptorBinding,
  WorkerDescriptorCodec,
  WorkerProcessTransport,
} from "../worker-client.js"
import { UntransferableReason, createUntransferableToken } from "./attachment.js"
import type { OwnerWireBinding } from "./request-codec.js"
import { NodeKinds, isFilesystemResource } from "../../core/node-kinds.js"
import {
  isSlotRelayedEndpoint,
  isSnapshotEndpoint,
  refuseUnmappableEndpoint,
} from "../../core/descriptor-adopt.js"
import { ResourceKind } from "./resource-kind.js"
import { SyntheticName } from "../../core/synthetic-names.js"
import { StageActionKind } from "../../vfs/kernel/stage-action-kind.js"

export function snapshotSpawnRequest(
  request: SpawnRequest,
  job: number,
  jobLifetime: JobLifetime | undefined,
  cwd: string,
  cgroup?: string,
  validatedAttributes?: Pick<SpawnRequest, "pgroup" | "setsid">,
): SpawnRequest {
  const processKind = checkedProcessKind(request.processKind)
  const attributes =
    validatedAttributes ??
    checkedSpawnAttributes({
      processKind,
      pgroup: objectHasOwn(request, "pgroup") ? request.pgroup : undefined,
      setsid: objectHasOwn(request, "setsid") ? request.setsid : undefined,
    })
  return {
    executable: request.executable,
    processKind,
    argv: request.argv.slice(),
    env: { ...request.env },
    cwd,
    job,
    ...(jobLifetime === undefined ? {} : { jobLifetime }),
    fds: request.fds.map((binding) => ({ ...binding })),
    ...(request.exactDescriptors ? { exactDescriptors: true } : {}),
    ...(request.fileActions ? { fileActions: request.fileActions.slice() } : {}),
    ...(request.signalMask === undefined ? {} : { signalMask: request.signalMask }),
    ...(request.signalDefault === undefined ? {} : { signalDefault: request.signalDefault }),
    ...(request.searchPath === undefined ? {} : { searchPath: request.searchPath }),
    ...(request.observeStart ? { observeStart: true } : {}),
    ...snapshotSpawnWorker(request.worker),
    ...(cgroup === undefined ? {} : { cgroup }),
    ...attributes,
  }
}

export interface ExactExecEntry {
  readonly fd: number
  readonly descriptor: Descriptor
}

export interface ExactExecPlan {
  readonly entries: readonly ExactExecEntry[]
}

interface SimulatedSlot {
  readonly sourceIndex: number | undefined
  readonly isVfs: boolean
  readonly isKernelBacked: boolean
  cloexec: boolean
}

function applySimulatedAction(table: Map<number, SimulatedSlot>, action: StageFileAction): boolean {
  if (action.kind === StageActionKind.OPEN) {
    mapSet(table, action.targetFd, {
      sourceIndex: undefined,
      isVfs: true,
      isKernelBacked: true,
      cloexec: action.cloexec,
    })
    return true
  }
  if (action.kind === StageActionKind.CLOSE) {
    if (!mapHas(table, action.fd)) return false
    mapDelete(table, action.fd)
    return true
  }
  if (action.kind === StageActionKind.CLOSEFROM) {
    const victims: number[] = []
    mapForEach(table, (_slot, fd) => {
      if (fd >= action.lowFd) arrayAppend(victims, fd)
    })
    for (let index = 0; index < victims.length; index++) mapDelete(table, victims[index]!)
    return true
  }
  if (action.kind === StageActionKind.DUP2) {
    const src = mapGet(table, action.oldFd)
    if (!src) return false
    if (action.oldFd === action.newFd) {
      src.cloexec = false
      return true
    }
    mapSet(table, action.newFd, {
      sourceIndex: src.sourceIndex,
      isVfs: src.isVfs,
      isKernelBacked: src.isKernelBacked,
      cloexec: false,
    })
    return true
  }
  if (action.kind === StageActionKind.FCHDIR) {
    const src = mapGet(table, action.fd)
    return src !== undefined && src.isVfs
  }
  return true
}

function recordNonKernelSources(
  table: Map<number, SimulatedSlot>,
  out: Set<number>,
  includeCloexec: boolean,
): void {
  mapForEach(table, (slot) => {
    if (
      (!includeCloexec && slot.cloexec) ||
      slot.sourceIndex === undefined ||
      slot.isKernelBacked
    ) {
      return
    }
    setAdd(out, slot.sourceIndex)
  })
}

function exportableNonVfsSources(
  snapshot: ReturnType<DescriptorTable["snapshotAll"]>,
  actions: readonly StageFileAction[] | undefined,
): Set<number> {
  const table = new MapConstructor<number, SimulatedSlot>()
  for (let index = 0; index < snapshot.length; index++) {
    const entry = snapshot[index]!
    const isVfs = isVfsDescriptor(entry.descriptor)
    mapSet(table, entry.fd, {
      sourceIndex: index,
      isVfs,
      isKernelBacked: isKernelBacked(entry.descriptor),
      cloexec: entry.cloexec,
    })
  }
  const needed = new SetConstructor<number>()
  const list = actions ?? []
  for (let index = 0; index < list.length; index++) {
    const action = list[index]!
    if (action.kind === StageActionKind.OPEN) recordNonKernelSources(table, needed, true)
    if (!applySimulatedAction(table, action)) return needed
  }
  recordNonKernelSources(table, needed, false)
  return needed
}

function isVfsDescriptor(source: Descriptor): boolean {
  return isFilesystemResource(source.resource.kind)
}

/**
 * Refuse an endpoint this realm cannot map and no spawn or exec can carry. One the kernel relays
 * by slot (another lane's pipe end) travels as that slot instead.
 */
function refuseUnmappable(source: Descriptor): void {
  refuseUnmappableEndpoint(source.resource)
}

/**
 * Files, directories, kernel sockets and endpoints the kernel relays by slot travel as kernel
 * slots; other streams travel as resources.
 */
function isKernelBacked(source: Descriptor): boolean {
  return isVfsDescriptor(source) || isKernelSocket(source) || isSlotRelayedEndpoint(source.resource)
}

/**
 * A kernel-backed descriptor exports one resource per kernel slot. A stream's endpoint slot is
 * per fd, so a dup'd stream keys by its description alone and the child gets one description.
 */
function exportDescriptorRef(
  source: Descriptor,
  pid: number,
  references: Map<OpenDescription | number, Map<number | undefined, number>>,
  resources: unknown[],
  codec: WorkerDescriptorCodec,
): number {
  const kfd = isKernelBacked(source) ? descriptorKernelFd(source) : undefined
  let byKfd = mapGet(references, source.description)
  if (!byKfd) {
    byKfd = new MapConstructor()
    mapSet(references, source.description, byKfd)
  }
  let reference = mapGet(byKfd, kfd)
  if (reference === undefined) {
    reference = resources.length
    arrayAppend(resources, codec.export(source, pid))
    mapSet(byKfd, kfd, reference)
  }
  return reference
}

/** Export explicit `{ child, parent }` bindings for legacy spawn and exec requests. */
export function exportLegacyBindings(
  transport: WorkerProcessTransport,
  request: Pick<SpawnRequest, "fds">,
  sources: readonly Descriptor[],
  references: Map<OpenDescription, Map<number | undefined, number>>,
  codec: WorkerDescriptorCodec,
): void {
  const exec = transport.generation > 1
  for (let index = 0; index < sources.length; index++) {
    const source = sources[index]!
    // Deduplicate by (OpenDescription, kernel slot access) so siblings with distinct kernel
    // rights export their own kernel slot while siblings with identical rights share one clone.
    const kfd = isKernelBacked(source) ? descriptorKernelFd(source) : undefined
    const variant = kfd !== undefined ? (descriptorSlotAccess(source) ?? kfd) : undefined
    let byVariant = mapGet(references, source.description)
    if (!byVariant) {
      byVariant = new MapConstructor()
      mapSet(references, source.description, byVariant)
    }
    let reference = mapGet(byVariant, variant)
    if (reference === undefined) {
      reference = transport.resources.length
      arrayAppend(transport.resources, codec.export(source, transport.pid))
      mapSet(byVariant, variant, reference)
    }
    arrayAppend(transport.bindings, {
      fd: request.fds[index]!.child,
      reference,
      rightsBase: source.rightsBase,
      rightsInheriting: source.rightsInheriting,
      ...(exec && source.preopen !== undefined ? { preopen: source.preopen } : {}),
      ...(exec ? sourceSlot(source) : {}),
    })
  }
}

/** Whether this realm holds a descriptor that only the kernel's own copy of the table can carry. */
export function holdsSnapshotEndpoint(descriptors: DescriptorTable): boolean {
  const snapshot = descriptors.snapshotAll()
  for (let index = 0; index < snapshot.length; index++)
    if (isSnapshotEndpoint(snapshot[index]!.descriptor.resource)) return true
  return false
}

function copiedByFork(source: Descriptor): boolean {
  const resource = source.resource
  if (isSnapshotEndpoint(resource) || isSlotRelayedEndpoint(resource)) return true
  if (resource.kind === NodeKinds.PIPE) return resource.kernelEndpoint?.ring !== undefined
  if (resource.kind === NodeKinds.DEVICE) return resource.device === SyntheticName.NULL
  return (
    resource.kind === NodeKinds.FILE || resource.kind === NodeKinds.PATH || isKernelSocket(source)
  )
}

/**
 * Snapshot and export all live descriptors for an exact-table `posix_spawn`.
 * Keys VFS resources by exact kernel fd, preserves `preopen` and `cloexec`, keeps socket slot
 * identity through ordered actions (deferring transfer refusal until after actions), keeps
 * non-VFS descriptors reachable during ordered `open` actions exported so alias reopens can
 * reference them even if later closed or `FD_CLOEXEC`, and skips exporting non-VFS descriptors
 * that are neither reachable during an `open` nor surviving staging.
 */
export function exportExactSpawnBindings(
  descriptors: DescriptorTable,
  actions: readonly StageFileAction[] | undefined,
  codec: WorkerDescriptorCodec,
  pid: number,
  stage?: Pick<StageContextRequest, "dropCloexec" | "forkSnapshot">,
): { readonly bindings: OwnerWireBinding[]; readonly resources: unknown[] } {
  const snapshot = descriptors.snapshotAll()
  // The kernel copies the table itself. The export only describes what that copy needs help with.
  const forkSnapshot = stage?.forkSnapshot === true
  const neededNonVfs =
    stage?.dropCloexec === false || forkSnapshot
      ? undefined
      : exportableNonVfsSources(snapshot, actions)
  const references = new MapConstructor<OpenDescription | number, Map<number | undefined, number>>()
  const bindings: OwnerWireBinding[] = []
  const resources: unknown[] = []
  let socketRef: number | undefined
  let droppedRef: number | undefined
  for (let index = 0; index < snapshot.length; index++) {
    const entry = snapshot[index]!
    const resource = entry.descriptor.resource
    // Authoritative fork snapshots decide relayed/snapshot endpoints at the kernel cut,
    // matching exact exec (`prepareExactExec`).
    if (forkSnapshot && copiedByFork(entry.descriptor)) continue
    const kind = resource.kind
    const kernelSocket = isKernelSocket(entry.descriptor)
    let reference: number | undefined
    if (kind === NodeKinds.SOCKET && !kernelSocket) {
      if (socketRef === undefined) {
        socketRef = resources.length
        arrayAppend(resources, createUntransferableToken(UntransferableReason.SOCKET))
      }
      reference = socketRef
    } else if (!neededNonVfs && resource.kind === NodeKinds.PIPE && resource.kernelEndpoint?.ring) {
      // The full clone already owns this ring. A second transfer would reserve it twice.
      const kernelFd = descriptorKernelFd(entry.descriptor)
      if (kernelFd !== entry.fd)
        throw new ProcessError(ProcessErrno.BADF, "pipe has no matching slot")
      reference = resources.length
      arrayAppend(resources, {
        kind: ResourceKind.ENDPOINT,
        kernelFd,
        slotIncarnation: descriptorSlotIncarnation(entry.descriptor),
      })
    } else if (neededNonVfs && !isKernelBacked(entry.descriptor) && !setHas(neededNonVfs, index)) {
      if (droppedRef === undefined) {
        droppedRef = resources.length
        arrayAppend(resources, createUntransferableToken(UntransferableReason.DROPPED))
      }
      reference = droppedRef
    } else {
      refuseUnmappable(entry.descriptor)
      reference = forkSnapshot
        ? exportWhileHeld(descriptors, entry, pid, references, resources, codec, true)
        : exportDescriptorRef(entry.descriptor, pid, references, resources, codec)
      // Another thread closed or replaced it, and the kernel's copy knows what is there instead.
      if (reference === undefined) continue
    }
    arrayAppend(bindings, {
      fd: entry.fd,
      reference,
      rightsBase: entry.descriptor.rightsBase,
      rightsInheriting: entry.descriptor.rightsInheriting,
      ...(entry.descriptor.preopen === undefined ? {} : { preopen: entry.descriptor.preopen }),
      ...(entry.cloexec ? { cloexec: true } : {}),
      ...(forkSnapshot ? sourceSlot(entry.descriptor) : {}),
    })
  }
  return { bindings, resources }
}

/**
 * Describe transferable resources for admission. The kernel chooses the final set and
 * compacts preopens from its own table when the successor is populated.
 */
export function prepareExactExec(descriptors: DescriptorTable): ExactExecPlan {
  const snapshot = descriptors.snapshotAll()
  const entries: ExactExecEntry[] = []
  for (let index = 0; index < snapshot.length; index++) {
    const entry = snapshot[index]!
    if (entry.cloexec) continue
    if (entry.descriptor.resource.kind === NodeKinds.SOCKET && !isKernelSocket(entry.descriptor)) {
      throw new ProcessError(ProcessErrno.NOTSUP, "socket inheritance is unsupported")
    }
    // The kernel's snapshot carries an end the process holds that this lane reaches by relay.
    if (isSnapshotEndpoint(entry.descriptor.resource)) continue
    refuseUnmappable(entry.descriptor)
    arrayAppend(entries, { fd: entry.fd, descriptor: entry.descriptor })
  }
  return { entries }
}

/**
 * Export `entry`, or `undefined` once another thread closed or replaced it, so that `fd` no longer
 * is what `entry` describes.
 */
function exportWhileHeld(
  descriptors: Pick<DescriptorTable, "holds">,
  entry: ExactExecEntry,
  pid: number,
  references: Map<OpenDescription | number, Map<number | undefined, number>>,
  resources: unknown[],
  codec: WorkerDescriptorCodec,
  forkSnapshot = false,
): number | undefined {
  try {
    // Adopting a sibling's aliases can create distinct local objects for one kernel description.
    if (forkSnapshot) {
      const key = descriptorSlotDescId(entry.descriptor) ?? entry.descriptor.description
      const existing = mapGet(references, key)
      if (existing) return mapGet(existing, undefined)
      const reference = resources.length
      arrayAppend(resources, codec.export(entry.descriptor, pid))
      const group = new MapConstructor<number | undefined, number>()
      mapSet(group, undefined, reference)
      mapSet(references, key, group)
      return reference
    }
    return exportDescriptorRef(entry.descriptor, pid, references, resources, codec)
  } catch (error) {
    rethrowStackExhaustion(error)
    if (!isClosedError(error) || descriptors.holds(entry.fd, entry.descriptor)) throw error
    return undefined
  }
}

/** A request on a slot that closed fails with `EBADF`, and on one that was replaced with `ESTALE`. */
function isClosedError(error: unknown): boolean {
  if (leftHandler(error)) return false
  if (!isInstance(error, FilesystemError) && !isInstance(error, ProcessError)) return false
  return error.errno === EBADF || error.errno === ESTALE
}

/**
 * Export proposed `execve` descriptor entries into the successor transport. One that another thread
 * closed or replaced meanwhile is left out: the kernel's snapshot finds what the slot holds then.
 */
export function exportExactExecBindings(
  descriptors: Pick<DescriptorTable, "holds">,
  entries: readonly ExactExecEntry[],
  codec: WorkerDescriptorCodec,
  pid: number,
  targetBindings: WorkerDescriptorBinding[],
  targetResources: unknown[],
): void {
  const references = new MapConstructor<OpenDescription | number, Map<number | undefined, number>>()
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]!
    const reference = exportWhileHeld(descriptors, entry, pid, references, targetResources, codec)
    if (reference === undefined) continue
    arrayAppend(targetBindings, {
      fd: entry.fd,
      reference,
      rightsBase: entry.descriptor.rightsBase,
      rightsInheriting: entry.descriptor.rightsInheriting,
      ...(entry.descriptor.preopen === undefined ? {} : { preopen: entry.descriptor.preopen }),
      ...sourceSlot(entry.descriptor),
    })
  }
}

/** The kernel slot an exec exports `descriptor` from, when this lane knows which one it is. */
function sourceSlot(descriptor: Descriptor): { sourceSlot?: SourceSlot } {
  const fd = descriptorKernelFd(descriptor)
  const incarnation = descriptorSlotIncarnation(descriptor)
  return fd === undefined || !incarnation ? {} : { sourceSlot: { fd, incarnation } }
}
