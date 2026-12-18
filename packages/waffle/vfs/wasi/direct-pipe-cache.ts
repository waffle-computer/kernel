import type { Readiness } from "../../core/descriptors.js"
import { FDFLAG_NONBLOCK } from "../../core/fd-flags.js"
import type { RelaySlot } from "../../core/relay/endpoint.js"
import { RIGHT_FD_READ, RIGHT_FD_WRITE, RIGHT_POLL_FD_READWRITE } from "../../core/rights.js"
import { SlotKind } from "../../core/slot-kind.js"
import {
  atomicsLoad,
  Int32ArrayConstructor,
  MapConstructor,
  mapClear,
  mapDelete,
  mapGet,
  mapSet,
  objectFreeze,
} from "../../proc/intrinsics.js"
import { SharedPipe } from "../../proc/pipe/shared-pipe.js"
import { PipeErrno, type PipeEndpoint } from "../../proc/pipes.js"
import { SlotAccess } from "../kernel/slot-table.js"
import type { VfsGuestClient } from "../transport/guest-client.js"
import { EndpointIoOp, LanePortMessage } from "../transport/lane-layout.js"
import type { InitialPipeMap } from "../worker/protocol.js"

const required = objectFreeze({
  [EndpointIoOp.READ]: { right: RIGHT_FD_READ, access: SlotAccess.READ },
  [EndpointIoOp.WRITE]: { right: RIGHT_FD_WRITE, access: SlotAccess.WRITE },
  [EndpointIoOp.POLL]: { right: RIGHT_POLL_FD_READWRITE, access: SlotAccess.POLL },
})
/** The pipe is not ready and the kernel already holds the descriptor: sleep, with nothing to ask. */
export const NOT_READY: unique symbol = Symbol("pipe not ready")
/** The write goes in parts, and moved none: the kernel has to hold the descriptor before the first. */
export const NEEDS_HOLD: unique symbol = Symbol("pipe write needs a hold")
/** A direct transfer that moved nothing and needs no request for the transfer itself. */
type Pending = typeof NOT_READY | typeof NEEDS_HOLD
type Transfer = typeof EndpointIoOp.READ | typeof EndpointIoOp.WRITE

interface DirectPipe {
  readonly incarnation: number
  readonly descId: number
  readonly endpoint: PipeEndpoint
  readonly fdflags: Int32Array | undefined
}

/**
 * Without `parts`, a blocking write that would go in parts moves none here. It takes the hold first,
 * so every part goes to the pipe the call started on.
 */
function transfer(
  endpoint: PipeEndpoint,
  op: Transfer,
  chunks: readonly Uint8Array[],
  parts: boolean,
): number | undefined {
  if (op === EndpointIoOp.READ) return endpoint.tryRead(chunks)
  return parts ? endpoint.tryWrite(chunks) : endpoint.writeWhole(chunks)
}

/** Only the kernel sends on this port. Views borrow the table's hold and never close it. */
export class DirectPipeCache {
  private readonly entries = new MapConstructor<number, DirectPipe>()

  constructor(
    private readonly attachGeneration: number | undefined,
    private readonly bootstrapClaim: SharedArrayBuffer | undefined,
    /** Whether another thread may replace a descriptor between two parts of a write. */
    private readonly threaded: boolean,
  ) {}

  receive(data: unknown): void {
    const message = data as InitialPipeMap | undefined
    if (message?.type !== LanePortMessage.MAP_PIPE || this.attachGeneration === undefined) return
    if (message.attachGeneration !== this.attachGeneration) return
    const { fd, slotIncarnation, descId, handle, direction, ring, fdflags } = message
    const pipe = new SharedPipe(handle, { bootstrapClaim: this.bootstrapClaim })
    mapSet(this.entries, fd, {
      incarnation: slotIncarnation,
      descId,
      endpoint: pipe.view({ ...ring, mode: direction }),
      fdflags: fdflags && new Int32ArrayConstructor(fdflags),
    })
  }

  clear(): void {
    mapClear(this.entries)
  }

  get(fd: number, incarnation: number): DirectPipe | undefined {
    const entry = mapGet(this.entries, fd)
    return entry?.incarnation === incarnation ? entry : undefined
  }

  tryIo(
    client: VfsGuestClient,
    slot: RelaySlot,
    op: typeof EndpointIoOp.POLL,
  ): Readiness | undefined
  tryIo(
    client: VfsGuestClient,
    slot: RelaySlot,
    op: Transfer,
    chunks: readonly Uint8Array[],
    immediate: boolean,
  ): number | Pending | undefined
  /** Undefined hands the call to ENDPOINT_IO, always after dropping the pin. */
  tryIo(
    client: VfsGuestClient,
    slot: RelaySlot,
    op: keyof typeof required,
    chunks?: readonly Uint8Array[],
    immediate?: boolean,
  ): number | Readiness | Pending | undefined {
    const { right, access } = required[op]
    const generation = client.validatedSlotGeneration(slot.fd, right)
    if (generation === undefined) return undefined
    const entry = this.get(slot.fd, slot.incarnation)
    if (!entry) return undefined
    const pinned = client.pinSlot(slot.fd, SlotKind.PIPE, access, slot.incarnation)
    if (!pinned) return this.evict(slot, entry)
    try {
      if (pinned.descId !== entry.descId) return this.evict(slot, entry)
      if (pinned.generation !== generation) return undefined
      if (op === EndpointIoOp.POLL) {
        // Match the relay wire. WASI derives poll bits from the caller's own grant.
        const { readable, writable, hangup, nbytes } = entry.endpoint.readiness()
        return { readable, writable, hangup, nbytes }
      }
      const blocking =
        !immediate && !(entry.fdflags && atomicsLoad(entry.fdflags, 0) & FDFLAG_NONBLOCK)
      const parts = !blocking || !this.threaded || client.callHeld
      const result = transfer(entry.endpoint, op, chunks!, parts)
      if (result === undefined) return NEEDS_HOLD
      if (result === -PipeErrno.BADF) return this.evict(slot, entry)
      if (result !== -PipeErrno.AGAIN || !blocking) return result
      return client.callHeld ? NOT_READY : undefined
    } finally {
      client.unpinSlot()
    }
  }

  private evict(slot: RelaySlot, entry: DirectPipe): undefined {
    if (mapGet(this.entries, slot.fd) === entry) mapDelete(this.entries, slot.fd)
    return undefined
  }
}
