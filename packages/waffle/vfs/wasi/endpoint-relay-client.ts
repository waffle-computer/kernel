import { rethrowStackExhaustion } from "../../proc/intrinsics/core.js"
import { NEEDS_HOLD, NOT_READY, type DirectPipeCache } from "./direct-pipe-cache.js"
import { EAGAIN } from "../../core/control/errno.js"
import type { Readiness } from "../../core/descriptors.js"
import type { DescriptorControl } from "../../core/filesystem.js"
import {
  DescriptorSlotChanged,
  type EndpointRelay,
  type RelaySlot,
} from "../../core/relay/endpoint.js"
import type { VfsGuestClient } from "../transport/guest-client.js"
import { Errno } from "../errno.js"
import { STATUS_FLAG_NONBLOCK } from "../kernel/slot-table.js"
import {
  ENDPOINT_POLL_NBYTES_SHIFT,
  ENDPOINT_TRY,
  ReplyFlagBit,
  EndpointIoOp,
  EndpointReadiness,
  FcntlFdCmd,
  LANE_PAYLOAD_BYTES,
  VfsOpcode,
} from "../transport/lane-layout.js"
import { posixToWasiErrno } from "./errno-map.js"

/** The largest `whence` a `SEEK` request's one payload byte carries. */
const MAX_WHENCE = 0xff

function totalLength(chunks: readonly Uint8Array[]): number {
  let total = 0
  for (const chunk of chunks) total += chunk.byteLength
  return total
}

/** Copy `bytes` into `chunks` in order. */
function scatter(bytes: Uint8Array, chunks: readonly Uint8Array[]): void {
  let offset = 0
  for (const chunk of chunks) {
    if (offset >= bytes.byteLength) return
    const part = bytes.subarray(offset, offset + chunk.byteLength)
    chunk.set(part)
    offset += part.byteLength
  }
}

/** At most one lane payload of `chunks`, in order. */
function gather(chunks: readonly Uint8Array[]): Uint8Array {
  const bytes = new Uint8Array(Math.min(totalLength(chunks), LANE_PAYLOAD_BYTES))
  let offset = 0
  for (const chunk of chunks) {
    if (offset >= bytes.byteLength) break
    const part = chunk.subarray(0, bytes.byteLength - offset)
    bytes.set(part, offset)
    offset += part.byteLength
  }
  return bytes
}

/**
 * Use an authorized, pinned pipe view when possible. A direct miss drops its pin
 * before asking the kernel to authorize and serve the transfer through ENDPOINT_IO.
 */
export function endpointRelayClient(
  client: VfsGuestClient,
  control: Pick<DescriptorControl, "inspectHandle">,
  directPipes?: DirectPipeCache,
): EndpointRelay {
  const invoke = (
    op: EndpointIoOp,
    slot: RelaySlot,
    count: number | bigint,
    payload?: Uint8Array,
    immediate = false,
  ) => {
    const reply = client.invokeSync(
      VfsOpcode.ENDPOINT_IO,
      op,
      BigInt(slot.fd),
      BigInt.asUintN(64, BigInt(count)),
      immediate ? BigInt(slot.incarnation) | ENDPOINT_TRY : BigInt(slot.incarnation),
      payload,
    )
    if (reply.errno === Errno.ESTALE && client.holdsDescriptor(slot.fd))
      throw new DescriptorSlotChanged()
    return reply
  }
  /** The smallest request that names the slot. The call's grant scope makes the kernel hold it. */
  const takeHold = (slot: RelaySlot) => {
    const { fd, incarnation } = slot
    const { F_GETFD } = FcntlFdCmd
    return (
      client.invokeSync(VfsOpcode.FCNTL_FD, F_GETFD, BigInt(fd), 0n, BigInt(incarnation)).errno ===
      0
    )
  }
  return {
    slotOf(handle) {
      const binding = control.inspectHandle(handle)
      const live = binding?.snapshot
      // Keep the incarnation the guest materialized, even when a blocked operation's
      // number is no longer live. The kernel compares it with the call's held entry.
      if (binding?.grant && client.holdsDescriptor(binding.kernelFd)) {
        return { fd: binding.kernelFd, incarnation: binding.grant.slotIncarnation }
      }
      return live && { fd: binding.kernelFd, incarnation: live.slotIncarnation }
    },
    read(slot, chunks, immediate) {
      const direct = directPipes?.tryIo(client, slot, EndpointIoOp.READ, chunks, immediate)
      if (direct === NOT_READY) return undefined
      if (typeof direct === "number") return direct
      // The whole size, though one reply carries less: the pipe has to know that the read fell short.
      const reply = invoke(EndpointIoOp.READ, slot, totalLength(chunks), undefined, immediate)
      const countRead = transferResult(reply, immediate)
      if (countRead !== undefined && countRead > 0)
        scatter(reply.payload.subarray(0, countRead), chunks)
      return countRead
    },
    write(slot, chunks, immediate) {
      let direct = directPipes?.tryIo(client, slot, EndpointIoOp.WRITE, chunks, immediate)
      // Without a hold the kernel serves the first part, or says why the slot is gone.
      if (direct === NEEDS_HOLD && takeHold(slot))
        direct = directPipes?.tryIo(client, slot, EndpointIoOp.WRITE, chunks, immediate)
      if (direct === NOT_READY) return undefined
      if (typeof direct === "number") return direct
      return transferResult(
        invoke(EndpointIoOp.WRITE, slot, 0, gather(chunks), immediate),
        immediate,
      )
    },
    readiness(slot): Readiness {
      const direct = directPipes?.tryIo(client, slot, EndpointIoOp.POLL)
      if (direct !== undefined) return direct
      const reply = invoke(EndpointIoOp.POLL, slot, 0)
      if (reply.errno !== 0) {
        return {
          readable: false,
          writable: false,
          hangup: false,
          error: posixToWasiErrno(reply.errno),
        }
      }
      const bits = Number(BigInt.asUintN(8, reply.res))
      return {
        readable: (bits & EndpointReadiness.READABLE) !== 0,
        writable: (bits & EndpointReadiness.WRITABLE) !== 0,
        hangup: (bits & EndpointReadiness.HANGUP) !== 0,
        nbytes: Number(reply.res >> ENDPOINT_POLL_NBYTES_SHIFT),
      }
    },
    unreadBytes(slot) {
      return result(invoke(EndpointIoOp.UNREAD, slot, 0))
    },
    nonBlocking(slot) {
      // The shared slot table publishes the description's flags; a lane without one asks.
      const live = client.readSlot(slot.fd)
      if (live)
        return (
          (slot.incarnation === 0 || live.slotIncarnation === slot.incarnation) && live.nonBlock
        )
      try {
        const flags = client.fcntlFdSync(slot.fd, FcntlFdCmd.F_GETFL, 0n, slot.incarnation)
        return (Number(flags) & STATUS_FLAG_NONBLOCK) !== 0
      } catch (error) {
        rethrowStackExhaustion(error)
        // The transfer names the slot too, and fails as the slot does.
        return false
      }
    },
    claim(slot, requested) {
      return result(invoke(EndpointIoOp.READ, slot, requested))
    },
    seek(slot, delta, whence) {
      // No whence is that large, and one byte would carry a truncated one the kernel accepts.
      if (!Number.isInteger(whence) || whence < 0 || whence > MAX_WHENCE) {
        return -posixToWasiErrno(Errno.EINVAL)
      }
      const reply = invoke(EndpointIoOp.SEEK, slot, delta, Uint8Array.of(whence))
      return reply.errno === 0 ? BigInt.asIntN(64, reply.res) : -posixToWasiErrno(reply.errno)
    },
    tell(slot) {
      const reply = invoke(EndpointIoOp.TELL, slot, 0)
      return reply.errno === 0 ? BigInt.asIntN(64, reply.res) : -posixToWasiErrno(reply.errno)
    },
  }
}

/** A reply's `res` as a count or offset that fits a number, or its negative WASI errno. */
function result(reply: { readonly errno: number; readonly res: bigint }): number {
  return reply.errno === 0 ? Number(BigInt.asIntN(64, reply.res)) : -posixToWasiErrno(reply.errno)
}

function transferResult(
  reply: { readonly errno: number; readonly res: bigint; readonly replyFlags: number },
  immediate: boolean,
) {
  const count = result(reply)
  if (count === -EAGAIN && !immediate && !(reply.replyFlags & ReplyFlagBit.PIPE_NONBLOCK))
    return undefined
  return count
}
