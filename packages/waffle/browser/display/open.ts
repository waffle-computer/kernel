import {
  GPU_ERRNO,
  GPU_TERMINAL,
  GraphicsMessage,
  OPEN_CONTROL_BYTES,
  OpenControl,
  OpenStatus,
  RECORD_RING_HEADER_BYTES,
  RING_PUBLICATION_WORD,
  RING_WAKE_CELL,
  type GraphicsOpen,
} from "./protocol.js"
import {
  sharedArrayBufferByteLength,
  SharedArrayBufferConstructor,
  reflectApply,
} from "../../proc/intrinsics.js"
import { descriptor } from "../../proc/intrinsics/core.js"
import { gpuPayloadLayout } from "./generated/graphics-layout.js"
const growableGetter = SharedArrayBufferConstructor
  ? descriptor(SharedArrayBufferConstructor.prototype, "growable")?.get
  : undefined
function fixedBuffer(value: unknown, bytes: number): value is SharedArrayBuffer {
  if (!SharedArrayBufferConstructor || !(value instanceof SharedArrayBufferConstructor))
    return false
  return (
    sharedArrayBufferByteLength(value) === bytes &&
    (!growableGetter || reflectApply(growableGetter, value, []) !== true)
  )
}
export function validGraphicsOpen(
  data: unknown,
  commandBytes: number,
  completionBytes: number,
): data is GraphicsOpen {
  if (!data || typeof data !== "object" || !("type" in data) || data.type !== GraphicsMessage.OPEN)
    return false
  if (!("id" in data) || !Number.isSafeInteger(data.id) || Number(data.id) <= 0) return false
  if (!("control" in data) || !fixedBuffer(data.control, OPEN_CONTROL_BYTES)) return false
  const commandRingBytes = commandBytes + RECORD_RING_HEADER_BYTES
  if (!("commands" in data) || !fixedBuffer(data.commands, commandRingBytes)) return false
  const replyRingBytes = completionBytes + RECORD_RING_HEADER_BYTES
  if (!("replies" in data) || !fixedBuffer(data.replies, replyRingBytes)) return false
  if (!("arena" in data) || !fixedBuffer(data.arena, gpuPayloadLayout.byteLength)) return false
  return distinctBuffers(data.control, data.commands, data.replies, data.arena)
}

/** The four rings of one display must not alias each other. */
function distinctBuffers(
  control: SharedArrayBuffer,
  commands: SharedArrayBuffer,
  replies: SharedArrayBuffer,
  arena: SharedArrayBuffer,
): boolean {
  if (control === commands || control === replies || commands === replies) return false
  return arena !== control && arena !== commands && arena !== replies
}

function terminateOpenRing(buffer: SharedArrayBuffer, reason: number): number {
  const publication = new BigInt64Array(buffer, 0, 1)
  let seen = Atomics.load(publication, RING_PUBLICATION_WORD)
  while (((seen >> 32n) & 0xffffffffn) === 0n) {
    const next = (BigInt(reason | 0) << 32n) | (seen & 0xffffffffn)
    const previous = Atomics.compareExchange(publication, RING_PUBLICATION_WORD, seen, next)
    if (previous === seen) {
      seen = next
      break
    }
    seen = previous
  }
  const cells = new Int32Array(buffer, 0, 16)
  Atomics.add(cells, RING_WAKE_CELL, 1)
  Atomics.notify(cells, RING_WAKE_CELL)
  return Number((seen >> 32n) & 0xffffffffn)
}

function isSettledOpen(open: GraphicsOpen): boolean {
  const control = new Int32Array(open.control)
  const reason = Atomics.load(control, OpenControl.reason)
  if (reason <= 0 || Atomics.load(control, OpenControl.status) >= 0) return false
  return (
    Number(
      (Atomics.load(new BigInt64Array(open.commands, 0, 1), RING_PUBLICATION_WORD) >> 32n) &
        0xffffffffn,
    ) === reason &&
    Number(
      (Atomics.load(new BigInt64Array(open.replies, 0, 1), RING_PUBLICATION_WORD) >> 32n) &
        0xffffffffn,
    ) === reason &&
    Atomics.load(new Int32Array(open.arena, gpuPayloadLayout.terminalOffset, 1), 0) === reason
  )
}

/** Settle a `GraphicsOpen` envelope from either the page or the display service without loading GPU rings. */
export function settleGraphicsOpen(
  open: GraphicsOpen,
  errno: number,
  reason: number,
  onlyPending = false,
): void {
  if (!onlyPending && isSettledOpen(open)) return
  const selected = terminateOpenRing(open.commands, reason)
  terminateOpenRing(open.replies, selected)
  Atomics.store(new Int32Array(open.arena, gpuPayloadLayout.terminalOffset, 1), 0, selected)
  const cells = new Int32Array(open.control)
  Atomics.store(cells, OpenControl.reason, selected)
  let openErrno = errno
  if (selected !== reason)
    openErrno = selected === GPU_TERMINAL.resource ? GPU_ERRNO.resource : GPU_ERRNO.terminal
  if (onlyPending) {
    Atomics.compareExchange(cells, OpenControl.status, OpenStatus.pending, openErrno)
  } else {
    const previous = Atomics.load(cells, OpenControl.status)
    if (previous >= 0) Atomics.compareExchange(cells, OpenControl.status, previous, openErrno)
  }
  Atomics.notify(cells, OpenControl.status)
}
