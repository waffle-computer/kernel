import { CellKind, type CellPublisher } from "../../core/relay/description-cell.js"
import type {
  AdoptedSlot,
  DescriptorControl,
  FileHandle,
  FileStat,
  KernelBinding,
  KernelEndpoint,
  SlotCacheSnapshot,
  SlotGrantView,
} from "../../core/filesystem.js"
import { adoptedPathTarget, pathTargetNodeKind } from "../../core/descriptor-binding.js"
import { ROOT_HANDLE } from "../../core/filesystem.js"
import { EBADF } from "../../core/control/errno.js"
import { allocateSharedControl } from "../../memory/allocator.ts"
import { NodeKinds } from "../../core/node-kinds.js"
import { SLOT_CLOSED } from "../../core/slot-closed.js"
import { SlotKind } from "../../core/slot-kind.js"
import { Errno, type ErrnoCode, VfsErrnoError } from "../errno.js"
import { FD_FLAG_CLOEXEC } from "../fcntl-fd-flags.js"
import type { GenerationStep, SlotDescription } from "../kernel/ofd.js"
import type { SlotKindValue } from "../kernel/slot-table.js"
import { arrayAppend } from "../../proc/intrinsics/core.js"
import type { GrantRequirement } from "../transport/grant-requirements.js"
import type { VfsGuestClient } from "../transport/guest-client.js"
import { laneCanBlock } from "../transport/guest-client-encoding.js"
import { FcntlFdCmd, VfsOpcode } from "../transport/lane-layout.js"
import {
  ROOT_GRANT_AUTHORITY_FD,
  ROOT_GRANT_BYTES,
  type Dup2SlotOptions,
  closeHeldSlot,
  describeSlot,
  dup2Slot,
  dupSlot,
  installEndpointSlot,
  installPipeSlots,
  narrowSlotGrant,
  parkSlot,
  readOpenSlot,
  reserveSlot,
  unpackGenerationStep,
  type OpenSlot,
} from "../transport/slot-description.js"
import { posixToWasiErrno } from "./errno-map.js"

/** Node kind of an endpoint slot's handle; its stream serves I/O and stat, never this adapter. */
const ENDPOINT_NODE_KIND = NodeKinds.FILE

function toSlotCacheSnapshot(snapshot: OpenSlot): SlotCacheSnapshot {
  return {
    generation: snapshot.generation,
    descId: snapshot.descId,
    slotIncarnation: snapshot.slotIncarnation,
    slotKind: snapshot.kind,
    endpointId: snapshot.endpointId,
    cloexec: snapshot.cloexec,
    datagram: snapshot.datagram,
    access: snapshot.access,
  }
}

function toGrantView(description: SlotDescription): SlotGrantView {
  return {
    generation: description.generation,
    descId: description.descId,
    slotIncarnation: description.slotIncarnation,
    cloexec: description.cloexec,
    datagram: description.datagram,
    characterDevice: description.characterDevice,
    access: description.access,
    rightsBase: description.grant.base,
    rightsInheriting: description.grant.inheriting,
    ...(description.grant.preopen === undefined ? {} : { preopen: description.grant.preopen }),
  }
}

function hasErrno(error: unknown, errno: ErrnoCode): boolean {
  return error instanceof VfsErrnoError && error.errno === errno
}

/** A kernel slot call's result, or its failure as a negative WASI errno. */
function slotCall<T>(call: () => T): T | number {
  try {
    return call()
  } catch (err) {
    if (err instanceof VfsErrnoError) return -posixToWasiErrno(err.errno)
    throw err
  }
}

/**
 * The adapter node kind a described slot's handle takes. A path-only slot's handle takes the kind
 * of what it names, so a path-only directory serves as a `*at` directory.
 */
function describedNodeKind(description: SlotDescription): FileStat["kind"] {
  if (description.kind === SlotKind.SOCKET) return NodeKinds.SOCKET
  if (description.kind !== SlotKind.VFS && description.kind !== SlotKind.PATH) {
    return ENDPOINT_NODE_KIND
  }
  if (description.kind === SlotKind.PATH) return pathTargetNodeKind(adoptedPathTarget(description))
  return description.directory ? NodeKinds.DIRECTORY : NodeKinds.FILE
}

interface OpenHandleInfo {
  readonly fd: number
  readonly nodeKind: FileStat["kind"]
  readonly refCount: number
  readonly slotIncarnation: number | undefined
  readonly description?: SlotDescription | undefined
  readonly flagStep?: GenerationStep | undefined
}

/** The adapter's handle records, as the descriptor control reads and changes them. */
export interface VfsDescriptorControlHost {
  inspectOpenHandle(handle: FileHandle): OpenHandleInfo | undefined
  noteFlagStep(handle: FileHandle, step: GenerationStep): void
  retainOpenHandle(handle: FileHandle): void
  releaseOpenHandle(handle: FileHandle): void
  releaseOpenHandles(handles: readonly FileHandle[]): void
  discardOpenHandle(handle: FileHandle): void
  /** Mark where a Phase 1 fork child's records start. */
  enterForkChild(): void
  /** Forget every record since the innermost fork child's mark, without closing its slot. */
  exitForkChild(): void
  /** A fresh record for kernel fd `fd`, which `description` describes when given. */
  adoptDuplicatedFd(
    fd: number,
    nodeKind: FileStat["kind"],
    description?: SlotDescription,
  ): FileHandle
  /** Re-point `handle`'s record at kernel fd `fd`, which `description` describes. */
  moveOpenHandle(handle: FileHandle, fd: number, description: SlotDescription): void
  /**
   * The kernel holds the endpoint of `handle`'s slot (a pipe end's ring or a terminal's hold) for
   * this lane: a close of the handle that the kernel says releases it here runs `release`.
   */
  holdEndpoint(handle: FileHandle, release: () => void): void
  /** The endpoint release `handle` holds, if any. */
  endpointHold(handle: FileHandle): (() => void) | undefined
  /** Where this lane publishes description cells, if anything serves them. */
  cellPublisher(): CellPublisher | undefined
}

/** A pipe pair arrives on its own notice. A transferred end gets a fresh publication per install. */
function publishCell(publisher: CellPublisher, endpoint: KernelEndpoint): string | undefined {
  const flags = endpoint.pipeFlags
  if (flags) {
    const posted = flags.posted
    flags.posted = undefined
    flags.kernelWrites = true
    return (
      posted ??
      publisher.post({
        kind: CellKind.PIPE_FLAGS,
        buffer: flags.buffer,
        ...(flags.allocationId !== undefined ? { allocationId: flags.allocationId } : {}),
      })
    )
  }
  if (endpoint.ttyFlags) {
    return publisher.post({ kind: CellKind.TTY_FLAGS, buffer: endpoint.ttyFlags })
  }
  if (!endpoint.shareCursor) return undefined
  return publisher.post({
    kind: CellKind.OFFSET,
    buffer: endpoint.shareCursor(allocateSharedControl),
  })
}

/** A failed second post or a refused install leaves neither publication on the page. */
function installWithCells<T>(
  host: VfsDescriptorControlHost,
  first: KernelEndpoint | undefined,
  second: KernelEndpoint | undefined,
  install: (firstId?: string, secondId?: string) => T,
): T {
  const publisher = host.cellPublisher()
  if (!publisher || !first) return install()
  const id = publishCell(publisher, first)
  let other: string | undefined
  try {
    if (second) other = publishCell(publisher, second)
    return install(id, other)
  } catch (error) {
    try {
      if (id !== undefined) publisher.withdraw(id)
    } finally {
      if (other !== undefined) publisher.withdraw(other)
    }
    throw error
  }
}

/**
 * Tie `endpoint`'s reference to `binding`'s handle when the install handed it to the kernel: the
 * reply marks the slot `relay` once the kernel holds a pipe end's ring or a terminal's hold.
 */
function holdInstalledEndpoint(
  host: VfsDescriptorControlHost,
  endpoint: KernelEndpoint | undefined,
  description: SlotDescription,
  binding: KernelBinding,
): KernelBinding {
  if (description.relay && endpoint?.hold) host.holdEndpoint(binding.handle, endpoint.hold())
  return binding
}

/** A terminal endpoint that hands the kernel its hold as it installs. */
function heldTerminal(endpoint: KernelEndpoint): boolean {
  return endpoint.slotKind === SlotKind.TTY && endpoint.hold !== undefined
}

/** A copy of `source`'s handle names the same held endpoint. */
function shareEndpointHold(
  host: VfsDescriptorControlHost,
  source: FileHandle,
  binding: KernelBinding,
): KernelBinding {
  const hold = host.endpointHold(source)
  if (hold) host.holdEndpoint(binding.handle, hold)
  return binding
}

function liveSnapshot(
  client: VfsGuestClient,
  fd: number,
  expectedIncarnation?: number,
): SlotCacheSnapshot | undefined {
  const status = readOpenSlot(client, fd)
  if (status === undefined) return undefined
  if (
    expectedIncarnation !== undefined &&
    expectedIncarnation !== 0 &&
    status.slotIncarnation !== expectedIncarnation
  ) {
    return undefined
  }
  return toSlotCacheSnapshot(status)
}

function rootGrant(client: VfsGuestClient, fd: number) {
  const reply = client.invokeSync(VfsOpcode.ROOT_GRANT, 0, BigInt(fd), 0n, 0n)
  if (reply.errno !== 0 || reply.payload.byteLength !== ROOT_GRANT_BYTES) return undefined
  const view = new DataView(reply.payload.buffer, reply.payload.byteOffset, ROOT_GRANT_BYTES)
  return {
    base: view.getBigUint64(0, true),
    inheriting: view.getBigUint64(BigUint64Array.BYTES_PER_ELEMENT, true),
  }
}

/** An endpoint this lane releases when the kernel says so, in the slot incarnation it was read at. */
interface HeldSlot {
  readonly release: () => void
  readonly incarnation: number
}

export function createVfsDescriptorControl(
  client: VfsGuestClient,
  host: VfsDescriptorControlHost,
): DescriptorControl {
  const bindingFor = (
    handle: FileHandle,
    fd: number,
    expectedIncarnation?: number,
    description?: SlotDescription,
  ): KernelBinding => ({
    handle,
    kernelFd: fd,
    snapshot: liveSnapshot(client, fd, expectedIncarnation ?? description?.slotIncarnation),
    ...(description === undefined ? {} : { grant: toGrantView(description) }),
  })
  const described = (description: SlotDescription, nodeKind: FileStat["kind"]): KernelBinding =>
    bindingFor(
      host.adoptDuplicatedFd(description.fd, nodeKind, description),
      description.fd,
      undefined,
      description,
    )
  let releaseTerminal: ((endpointId: number) => void) | undefined
  /** How this lane releases `slot`'s endpoint, when it is a terminal another lane installed. */
  const terminalHold = (kind: SlotKindValue, endpointId: number): (() => void) | undefined => {
    const release = releaseTerminal
    if (release === undefined || kind !== SlotKind.TTY) return undefined
    return () => release(endpointId)
  }
  /**
   * The endpoint in slot `fd` that this lane can release, with the incarnation it was read at:
   * `handle`'s own, while `handle` still names the slot, or a terminal. A sibling may have closed
   * the number and reused it since `handle` was bound, so its hold counts only at its incarnation.
   */
  const heldAt = (fd: number, handle?: FileHandle): HeldSlot | undefined => {
    const own = handle === undefined ? undefined : host.endpointHold(handle)
    if (own === undefined && releaseTerminal === undefined) return undefined
    const slot = readOpenSlot(client, fd)
    if (slot === undefined) return undefined
    const incarnation = slot.slotIncarnation
    const named =
      handle !== undefined && host.inspectOpenHandle(handle)?.slotIncarnation === incarnation
    const release = (named ? own : undefined) ?? terminalHold(slot.kind, slot.endpointId)
    return release && { release, incarnation }
  }
  /**
   * Replace slot `target` with a duplicate of `src`, releasing `held`, the endpoint it was read to
   * hold. When a sibling replaced that slot first, the kernel refuses with `ESTALE`, and itself
   * releases whatever the second try replaces.
   */
  const replaceSlot = (
    src: number,
    target: number,
    options: Dup2SlotOptions,
    held: HeldSlot | undefined,
  ) => {
    if (!held) return dup2Slot(client, src, target, options)
    try {
      return dup2Slot(client, src, target, {
        ...options,
        expectedDestIncarnation: held.incarnation,
        replacedHold: held.release,
      })
    } catch (err) {
      if (!hasErrno(err, Errno.ESTALE)) throw err
      return dup2Slot(client, src, target, options)
    }
  }
  /** Close the terminal in slot `fd`, which no handle here names, and release it here. */
  const closeUnboundTerminal = (fd: number, expected?: number): boolean => {
    const held = heldAt(fd)
    if (!held || (expected && held.incarnation !== expected)) return false
    try {
      closeHeldSlot(client, fd, held.incarnation, held.release)
      return true
    } catch (err) {
      // A sibling closed or replaced it first: the plain close decides what is there now.
      if (hasErrno(err, Errno.EBADF)) return false
      throw err
    }
  }
  return {
    releaseTerminalsWith: (release) => {
      releaseTerminal = release
    },
    admitRootAuthority: (fd) => {
      if (!rootGrant(client, fd)) throw new TypeError("invalid root admission")
    },
    readRootGrant: () => rootGrant(client, ROOT_GRANT_AUTHORITY_FD),
    inspectHandle: (handle) => {
      const info = host.inspectOpenHandle(handle)
      return info ? bindingFor(handle, info.fd, info.slotIncarnation, info.description) : undefined
    },
    withGrantRights: (checks, run) => {
      const requirements: GrantRequirement[] = []
      for (let i = 0; i < checks.length; i++) {
        const { handle, right, anyOf, generation, inheriting } = checks[i]!
        if (handle === ROOT_HANDLE) {
          arrayAppend(requirements, {
            fd: ROOT_GRANT_AUTHORITY_FD,
            right,
            inheriting,
            anyOf: anyOf === true,
          })
          continue
        }
        const info = host.inspectOpenHandle(handle)
        if (!info) continue
        arrayAppend(requirements, {
          generation,
          fd: info.fd,
          inheriting,
          right,
          anyOf: anyOf === true,
        })
      }
      return client.withGrantRights(requirements, run)
    },
    retainHandle: (handle) => host.retainOpenHandle(handle),
    releaseHandle: (handle) => host.releaseOpenHandle(handle),
    releaseHandles: (handles) => host.releaseOpenHandles(handles),
    dupHandle: (srcHandle, cloexec, options) => {
      const src = host.inspectOpenHandle(srcHandle)
      if (!src) return -EBADF
      return slotCall(() => {
        const description = dupSlot(client, src.fd, {
          cloexec,
          expectedSrcIncarnation: options?.expectedSrcIncarnation ?? src.slotIncarnation,
          attenuateWasiBase: options?.attenuateWasiRights,
          minFd: options?.minFd,
        })
        return shareEndpointHold(host, srcHandle, described(description, src.nodeKind))
      })
    },
    placeHandle: (srcHandle, target, options) => {
      const src = host.inspectOpenHandle(srcHandle)
      if (!src) return -EBADF
      return slotCall(() => {
        const placing = {
          cloexec: options.cloexec,
          move: options.move,
          limited: options.limited,
          expectedSrcIncarnation: src.slotIncarnation,
        }
        const held = heldAt(target, options.replaced)
        const description = replaceSlot(src.fd, target, placing, held)
        // The replaced slot is gone: forget its record before a record names the new one.
        if (options.replaced !== undefined) host.discardOpenHandle(options.replaced)
        if (!options.move)
          return shareEndpointHold(host, srcHandle, described(description, src.nodeKind))
        host.moveOpenHandle(srcHandle, target, description)
        return bindingFor(srcHandle, target, undefined, description)
      })
    },
    installEndpoint: (
      endpoint,
      grant,
      cloexec,
      targetFd,
      vacantOnly = false,
      nonBlock = false,
      append = false,
    ) =>
      slotCall(() => {
        const description = installWithCells(host, endpoint, undefined, (cellId) =>
          installEndpointSlot(client, {
            kind: endpoint.slotKind as SlotKindValue,
            endpointId: endpoint.endpointId,
            secondary: endpoint.secondary,
            cloexec,
            grant,
            ...(targetFd === undefined ? {} : { targetFd }),
            vacantOnly,
            ...(nonBlock ? { nonBlock: true } : {}),
            ...(append ? { append: true } : {}),
            ...(endpoint.ring === undefined ? {} : { ring: { ...endpoint.ring, flagsId: cellId } }),
            ...(heldTerminal(endpoint) ? { held: true } : {}),
            ...(endpoint.viaCtty ? { viaCtty: true } : {}),
            ...(endpoint.ttyFlags && cellId !== undefined ? { ttyFlags: cellId } : {}),
            ...(endpoint.shareCursor && cellId !== undefined ? { cursor: cellId } : {}),
          }),
        )
        const binding = described(description, ENDPOINT_NODE_KIND)
        return holdInstalledEndpoint(host, endpoint, description, binding)
      }),
    installPipe: (readBase, writeBase, cloexec, ends) =>
      slotCall(() => {
        const read = ends?.[0].ring
        const write = ends?.[1].ring
        const slots = installWithCells(host, ends?.[0], ends?.[1], (reader, writer) =>
          installPipeSlots(
            client,
            readBase,
            writeBase,
            cloexec,
            read && write
              ? [
                  { ...read, flagsId: reader },
                  { ...write, flagsId: writer },
                ]
              : undefined,
          ),
        )
        return [
          holdInstalledEndpoint(host, ends?.[0], slots[0], described(slots[0], ENDPOINT_NODE_KIND)),
          holdInstalledEndpoint(host, ends?.[1], slots[1], described(slots[1], ENDPOINT_NODE_KIND)),
        ] as const
      }),
    slotOccupied: (fd, wait) => {
      const status = client.readSlotStatus(fd)
      if (status !== undefined) return status !== SLOT_CLOSED
      // Before the owner acknowledges the lane's attach its slot table reads nothing: wait for the
      // acknowledgement, as any request would, and read again. The acknowledgement can land between
      // the read and the wait, so an empty read always settles rather than first asking whether
      // the attach is still pending.
      if (!client.settleAttachSync(wait)) return false
      return readOpenSlot(client, fd) !== undefined
    },
    listSlots: (wait) => {
      // As in `slotOccupied`: the slot table reads nothing until the attach is acknowledged, and
      // settling returns at once when it already is.
      client.settleAttachSync(wait)
      return client.listSlots()
    },
    adoptSlot: (fd) =>
      slotCall((): AdoptedSlot => {
        const description = describeSlot(client, fd)
        const binding = described(description, describedNodeKind(description))
        const hold = terminalHold(description.kind, description.endpointId)
        if (hold) host.holdEndpoint(binding.handle, hold)
        return {
          binding,
          slotKind: description.kind,
          endpointId: description.endpointId,
          directory: description.directory,
          pathTarget: description.pathTarget,
          append: description.append,
          relay: description.relay,
          directoryWake: description.directoryWake,
          viaCtty: description.viaCtty,
          kernelStatus: description.kernelStatus,
        }
      }),
    closeSlot: (fd, expected) => {
      if (closeUnboundTerminal(fd, expected)) return true
      try {
        client.closeFdSync(fd, expected)
        return true
      } catch (err) {
        if (hasErrno(err, Errno.EBADF)) return false
        throw err
      }
    },
    parkHandle: (handle) => {
      const src = host.inspectOpenHandle(handle)
      if (!src) return -EBADF
      return slotCall(() => {
        const description = parkSlot(client, src.fd, src.slotIncarnation ?? 0)
        host.moveOpenHandle(handle, description.fd, description)
        return 0
      })
    },
    reserveFd: (fd) => {
      const reserved = slotCall(() => reserveSlot(client, fd))
      return typeof reserved === "number" ? -reserved : 0
    },
    adoptKernelFd: (kernelFd, nodeKind) => {
      const handle = host.adoptDuplicatedFd(kernelFd, nodeKind)
      const slot = readOpenSlot(client, kernelFd)
      return { handle, kernelFd, snapshot: slot && toSlotCacheSnapshot(slot) }
    },
    discardHandle: (handle) => host.discardOpenHandle(handle),
    enterForkChild: () => host.enterForkChild(),
    exitForkChild: () => host.exitForkChild(),
    slotGeneration: (kernelFd) => client.slotGeneration(kernelFd),
    canBlock: () => laneCanBlock(client.view.ctrl),
    readSlot: (handle) => {
      const info = host.inspectOpenHandle(handle)
      if (!info) return SLOT_CLOSED
      const status = client.readSlotStatus(info.fd)
      if (status === undefined || status === SLOT_CLOSED) return status
      if (
        info.slotIncarnation !== undefined &&
        info.slotIncarnation !== 0 &&
        status.slotIncarnation !== info.slotIncarnation
      ) {
        return SLOT_CLOSED
      }
      return toSlotCacheSnapshot(status)
    },
    pinSlot: (handle, requiredAccess = 0) => {
      const info = host.inspectOpenHandle(handle)
      if (!info) return undefined
      const snapshot = client.pinSlot(info.fd, undefined, requiredAccess, info.slotIncarnation)
      if (!snapshot) return undefined
      return toSlotCacheSnapshot(snapshot)
    },
    unpinSlot: () => {
      client.unpinSlot()
    },
    getCloexec: (handle) => {
      const info = host.inspectOpenHandle(handle)
      if (!info) return undefined
      try {
        return (Number(client.fcntlFdSync(info.fd, FcntlFdCmd.F_GETFD)) & FD_FLAG_CLOEXEC) !== 0
      } catch (err) {
        if (err instanceof VfsErrnoError && err.errno === Errno.EBADF) return undefined
        throw err
      }
    },
    setCloexec: (handle, cloexec) => {
      const info = host.inspectOpenHandle(handle)
      if (!info) return EBADF
      try {
        const res = client.fcntlFdSync(
          info.fd,
          FcntlFdCmd.F_SETFD,
          cloexec ? BigInt(FD_FLAG_CLOEXEC) : 0n,
          info.slotIncarnation ?? 0,
        )
        host.noteFlagStep(handle, unpackGenerationStep(res))
        return 0
      } catch (err) {
        if (err instanceof VfsErrnoError) return posixToWasiErrno(err.errno)
        throw err
      }
    },
    flagStep: (handle) => host.inspectOpenHandle(handle)?.flagStep,
    describeGrant: (handle) => {
      const info = host.inspectOpenHandle(handle)
      if (!info) return -EBADF
      return slotCall(() => toGrantView(describeSlot(client, info.fd, info.slotIncarnation ?? 0)))
    },
    narrowGrant: (handle, base, inheriting, options) => {
      const info = host.inspectOpenHandle(handle)
      if (!info) return -EBADF
      return slotCall(() =>
        toGrantView(
          narrowSlotGrant(client, info.fd, base, inheriting, info.slotIncarnation ?? 0, options),
        ),
      )
    },
  }
}
