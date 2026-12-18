import {
  descriptor,
  ErrorConstructor,
  objectFreeze,
  objectHasOwn,
} from "../proc/intrinsics/core.ts"
import { endpointInode, SlotKind } from "./slot-kind.js"
import {
  FilesystemError,
  type FileHandle,
  type FileStat,
  type KernelEndpoint,
  type SlotCacheSnapshot,
  type SlotGrantView,
  type WasiGrantRequest,
} from "./filesystem.js"
import { EMFILE, ENFILE, ENOTCAPABLE } from "./control/errno.js"
import { NodeKinds, PathTarget, type PathTargetValue } from "./node-kinds.js"
import type { Descriptor, OpenDescription, Resource, Stream } from "./descriptors.js"

/** A table entry. Internal slot-cache metadata and close-on-exec are own data properties on every
 * binding, and only the table reads or writes them, so no inherited accessor ever receives a
 * binding as its receiver. A kernel-backed binding's rights, preopen name and close-on-exec are a
 * cache of its slot's kernel grant, exact for slot generation `slotGen` only. */
export interface Binding extends Descriptor {
  resource: Resource
  cloexec: boolean
  tableId: number
  kernelFd: number | undefined
  ownsHandle: boolean
  handleReleased: boolean
  slotGen: number | undefined
  slotDescId: number | undefined
  slotIncarnation: number | undefined
  slotKind: number | undefined
  endpointId: number | undefined
  slotAccess: number | undefined
  /** The handle of a stream's endpoint slot; files, directories and kernel sockets use their own. */
  slotHandle: FileHandle | undefined
  /** The stream `slotHandle` was bound for; a copy that swaps its stream loses the slot. */
  slotStream: Resource | undefined
}
/** `slotGen` value that forces the next use to refetch the slot's grant. */
export const GRANT_STALE = -1
/** An own data property's value; never runs an inherited or own accessor. An accessor
 * descriptor has no own `value`, so it reads as absent rather than from the prototype chain. */
export function ownValue(object: object, key: string): unknown {
  const property = descriptor(object, key)
  if (property === undefined || !objectHasOwn(property, "value")) return undefined
  return property.value
}

/** Return the kernel fd bound to `entry` by its owning `DescriptorTable`, if any. */
export function descriptorKernelFd(entry: Descriptor): number | undefined {
  const fd = ownValue(entry, "kernelFd")
  return typeof fd === "number" ? fd : undefined
}
/** Return the cached kernel slot access mask for `entry`, if any. */
export function descriptorSlotAccess(entry: Descriptor): number | undefined {
  const access = ownValue(entry, "slotAccess")
  return typeof access === "number" ? access : undefined
}
/** Return the cached kernel slot incarnation for `entry`, if any. */
export function descriptorSlotIncarnation(entry: Descriptor): number | undefined {
  const inc = ownValue(entry, "slotIncarnation")
  return typeof inc === "number" ? inc : undefined
}
/**
 * The inode number `entry`'s kernel pipe or socket slot reports (`endpointInode`), as the
 * kernel's `fstat` and `/proc` link text do; 0 for any other descriptor.
 */
export function descriptorEndpointInode(entry: Descriptor): number {
  const slotKind = ownValue(entry, "slotKind")
  const endpointId = ownValue(entry, "endpointId")
  if (typeof slotKind !== "number" || typeof endpointId !== "number") return 0
  return endpointInode(slotKind, endpointId)
}
/** Return the cached kernel description id (`descId`) for `entry`, if any. */
export function descriptorSlotDescId(entry: Descriptor): number | undefined {
  const descId = ownValue(entry, "slotDescId")
  return typeof descId === "number" ? descId : undefined
}

export function resourceHandle(resource: Resource): FileHandle | undefined {
  if (!isStream(resource)) return resource.handle
  return resource.kernelHandle
}
/** The kernel handle behind `entry`: its resource's own, or its stream's endpoint slot. */
export function descriptorHandle(entry: Descriptor): FileHandle | undefined {
  const own = resourceHandle(entry.resource)
  if (own !== undefined) return own
  const slot = ownValue(entry, "slotHandle")
  if (typeof slot !== "number") return undefined
  // A spread copy that swapped in another stream would otherwise carry this stream's slot.
  return ownValue(entry, "slotStream") === entry.resource ? slot : undefined
}
export function bindingHandle(entry: Binding): FileHandle | undefined {
  return resourceHandle(entry.resource) ?? entry.slotHandle
}
export function isStream(resource: Resource): resource is Stream {
  return (
    resource.kind !== NodeKinds.FILE &&
    resource.kind !== NodeKinds.DIRECTORY &&
    resource.kind !== NodeKinds.PATH
  )
}
/** `runtime_proc.fd_kind` values; append-only, as docs/host-abi.md records them. */
const RuntimeFdKind = objectFreeze({
  OTHER: 0,
  PIPE: 1,
  TERMINAL: 2,
  FILE: 3,
  DIRECTORY: 4,
  SOCKET: 5,
} as const)
export type RuntimeFdKindValue = (typeof RuntimeFdKind)[keyof typeof RuntimeFdKind]
/** The `runtime_proc.fd_kind` of `resource`; a path-only descriptor holds no resource to classify. */
export function runtimeFdKind(resource: Resource): RuntimeFdKindValue {
  switch (resource.kind) {
    case NodeKinds.PIPE:
      return RuntimeFdKind.PIPE
    case NodeKinds.TERMINAL:
      return RuntimeFdKind.TERMINAL
    case NodeKinds.DEVICE:
      return resource.virtualFile ? RuntimeFdKind.FILE : RuntimeFdKind.OTHER
    case NodeKinds.FILE:
      return RuntimeFdKind.FILE
    case NodeKinds.DIRECTORY:
      return RuntimeFdKind.DIRECTORY
    case NodeKinds.SOCKET:
      return RuntimeFdKind.SOCKET
    case NodeKinds.PATH:
    default:
      return RuntimeFdKind.OTHER
  }
}
/** The node kind a kernel handle for `resource` records; a path-only one records what it names. */
export function resourceNodeKind(resource: Resource): FileStat["kind"] {
  if (resource.kind === NodeKinds.DIRECTORY) return NodeKinds.DIRECTORY
  if (resource.kind === NodeKinds.SOCKET) return NodeKinds.SOCKET
  if (resource.kind !== NodeKinds.PATH) return NodeKinds.FILE
  return pathTargetNodeKind(resource.target)
}
/**
 * The node kind a path-only handle records: a directory or symbolic link as itself, so the handle
 * serves as a `*at` directory or for `readlinkat`, and any other inode as a file.
 */
export function pathTargetNodeKind(target: PathTargetValue | undefined): FileStat["kind"] {
  if (target === PathTarget.DIRECTORY) return NodeKinds.DIRECTORY
  if (target === PathTarget.SYMLINK) return NodeKinds.SYMLINK
  return NodeKinds.FILE
}
/** What an adopted path-only slot names, as the kernel's description of it says. */
export function adoptedPathTarget(slot: {
  readonly pathTarget: PathTargetValue | undefined
}): PathTargetValue {
  if (slot.pathTarget === undefined) throw new TypeError("path-only slot names no inode kind")
  return slot.pathTarget
}
/**
 * The directory handle `resource` serves as a `*at` directory or for `fchdir`: an open directory's,
 * or a path-only descriptor's that names a directory.
 */
export function directoryHandle(resource: Resource): FileHandle | undefined {
  if (resource.kind === NodeKinds.DIRECTORY) return resource.handle
  if (resource.kind === NodeKinds.PATH && resource.target === PathTarget.DIRECTORY) {
    return resource.handle
  }
  return undefined
}
export function isCharacterDevice(resource: Extract<Resource, { kind: "file" }>): boolean {
  return objectHasOwn(resource, "characterDevice") && resource.characterDevice === true
}
export function resourceWithHandle(resource: Resource, handle: FileHandle): Resource {
  if (resource.kind === NodeKinds.FILE) {
    return {
      kind: NodeKinds.FILE,
      handle,
      append: resource.append,
      fdflags: resource.fdflags,
      characterDevice: isCharacterDevice(resource),
    }
  }
  if (resource.kind === NodeKinds.DIRECTORY) return { kind: NodeKinds.DIRECTORY, handle }
  if (resource.kind === NodeKinds.PATH)
    return { kind: NodeKinds.PATH, handle, target: resource.target }
  if (resource.withHandle) return resource.withHandle(handle)
  return resource
}
export interface ForkTableSnapshot {
  readonly rootGrant?: WasiGrantRequest
  readonly entries: Map<number, Binding>
  readonly boundHandles: Map<FileHandle, number>
  readonly boundDescriptions: Map<OpenDescription, number>
  readonly next: number
}

/** Whether the child adopted the same slot with no access beyond the parent's grant. */
export function matchesForkParentGrant(
  parentEntry: Binding,
  childSnap: SlotCacheSnapshot | undefined,
): boolean {
  if (!childSnap) return false
  if (
    parentEntry.slotIncarnation !== undefined &&
    parentEntry.slotIncarnation !== 0 &&
    childSnap.slotIncarnation !== parentEntry.slotIncarnation
  ) {
    return false
  }
  if (parentEntry.slotDescId !== undefined && childSnap.descId !== parentEntry.slotDescId) {
    return false
  }
  if (
    parentEntry.slotKind !== undefined &&
    childSnap.slotKind !== undefined &&
    childSnap.slotKind !== parentEntry.slotKind
  ) {
    return false
  }
  if (
    parentEntry.endpointId !== undefined &&
    childSnap.endpointId !== undefined &&
    childSnap.endpointId !== parentEntry.endpointId
  ) {
    return false
  }
  if (
    parentEntry.slotAccess !== undefined &&
    (childSnap.access & parentEntry.slotAccess) !== childSnap.access
  ) {
    return false
  }
  return true
}

/** Whether `resource` is a pipe end the kernel installs in `INSTALL_PIPE`'s `secondary` role. */
export function isPipeEnd(resource: Resource, secondary: boolean): boolean {
  if (!isStream(resource)) return false
  const endpoint = resource.kernelEndpoint
  return endpoint?.slotKind === SlotKind.PIPE && endpoint.secondary === secondary
}
/** The kernel endpoints of a pipe's two ends, read end first, when both are pipe-end streams. */
export function pipeKernelEndpoints(
  read: Resource,
  write: Resource,
): readonly [KernelEndpoint, KernelEndpoint] | undefined {
  if (!isStream(read) || !isStream(write)) return undefined
  const readEnd = read.kernelEndpoint
  const writeEnd = write.kernelEndpoint
  return readEnd && writeEnd ? [readEnd, writeEnd] : undefined
}
/**
 * The error a refused kernel bind throws. A full kernel table reads as a full descriptor table,
 * and a kernel out of pipe ids reaches the guest as ENFILE.
 */
export function bindFailure(bound: number): Error {
  if (bound === -ENOTCAPABLE) return new FilesystemError(ENOTCAPABLE, "Open grant was narrowed")
  if (bound === -EMFILE) return new RangeError("descriptor table is full")
  if (bound === -ENFILE) return new FilesystemError(ENFILE, "kernel open file limit reached")
  return new ErrorConstructor(`kernel descriptor bind failed (${bound})`)
}

/** Record the slot identity a binding is bound to; its grant cache starts stale. */
export function syncBindingSnapshot(
  binding: Binding,
  snapshot: SlotCacheSnapshot | undefined,
): void {
  if (!snapshot) {
    binding.slotGen = undefined
    binding.slotDescId = undefined
    binding.slotIncarnation = undefined
    binding.slotKind = undefined
    binding.endpointId = undefined
    binding.slotAccess = undefined
    return
  }
  binding.slotGen = GRANT_STALE
  binding.slotDescId = snapshot.descId
  binding.slotIncarnation = snapshot.slotIncarnation
  binding.slotKind = snapshot.slotKind
  binding.endpointId = snapshot.endpointId
  binding.slotAccess = snapshot.access
}

/**
 * Whether the grant the creating operation reported needs no narrowing call: it grants nothing the
 * binding asked to drop (narrowing would leave it as it is) and names the binding's preopen. A
 * stale report is safe: its generation no longer matches the slot.
 */
export function grantWithinBinding(binding: Binding, grant: SlotGrantView): boolean {
  return (
    (grant.rightsBase & ~binding.rightsBase) === 0n &&
    (grant.rightsInheriting & ~binding.rightsInheriting) === 0n &&
    (binding.preopen === undefined || grant.preopen === binding.preopen)
  )
}

/** Take the kernel's exact grant as this binding's rights, close-on-exec and preopen name. */
export function applyGrant(binding: Binding, grant: SlotGrantView): void {
  binding.slotGen = grant.generation
  binding.rightsBase = grant.rightsBase
  binding.rightsInheriting = grant.rightsInheriting
  binding.preopen = grant.preopen
  binding.cloexec = grant.cloexec
  binding.slotAccess = grant.access
  const resource = binding.resource
  if (resource.kind === NodeKinds.FILE && isCharacterDevice(resource) !== grant.characterDevice)
    binding.resource = { ...resource, characterDevice: grant.characterDevice }
}

/** Whether `status` describes a slot that no longer holds `entry`'s description. */
export function isStaleSnapshot(entry: Binding, status: SlotCacheSnapshot): boolean {
  if (entry.slotDescId !== undefined && status.descId !== entry.slotDescId) return true
  if (
    entry.slotKind !== undefined &&
    status.slotKind !== undefined &&
    status.slotKind !== entry.slotKind
  ) {
    return true
  }
  if (
    entry.endpointId !== undefined &&
    status.endpointId !== undefined &&
    status.endpointId !== entry.endpointId
  ) {
    return true
  }
  return (
    entry.slotIncarnation !== undefined &&
    entry.slotIncarnation !== 0 &&
    status.slotIncarnation !== entry.slotIncarnation
  )
}

/** The kernel handle `entry` still holds, if it holds one. */
export function liveHandle(entry: Binding): FileHandle | undefined {
  if (entry.handleReleased || entry.kernelFd === undefined) return undefined
  return bindingHandle(entry)
}
/** Mark `entry`'s handle gone: the kernel replaced its slot and the control forgot its record. */
export function forgetHandle(entry: Binding): void {
  entry.handleReleased = true
  entry.ownsHandle = false
}
