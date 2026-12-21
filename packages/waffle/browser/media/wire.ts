import { GPU_CHUNK_OPCODE } from "../display/generated/graphics-layout.js"
import { GpuProtocolError, GpuResourceError } from "../gpu/protocol.js"
import { MEDIA_WIRE, MediaCommandOpcode, MediaReplyOpcode, RetryDisposition } from "./protocol.js"

const encoder = new TextEncoder()
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

const VALID_COMMAND_OPCODES: ReadonlySet<number> = new Set(Object.values(MediaCommandOpcode))
const VALID_REPLY_OPCODES: ReadonlySet<number> = new Set(Object.values(MediaReplyOpcode))

export interface DecodedMediaCommand {
  readonly opcode: MediaCommandOpcode
  readonly requestId: number
  readonly meta: Record<string, unknown>
  readonly binary: Uint8Array
}

export interface DecodedMediaReply {
  readonly opcode: MediaReplyOpcode
  readonly retryDisposition: RetryDisposition
  readonly requestId: number
  readonly status: number
  readonly releasedArenaSlot: number
  readonly releasedArenaGen: number
  readonly meta: Record<string, unknown>
}

export interface EncodeMediaReplyInput {
  readonly opcode: MediaReplyOpcode
  readonly requestId: number
  readonly status: number
  readonly retryDisposition?: RetryDisposition
  readonly releasedArenaSlot?: number
  readonly releasedArenaGen?: number
  readonly meta?: Record<string, unknown>
}

function alignUp8(bytes: number): number {
  const rem = bytes % MEDIA_WIRE.recordAlign
  return rem === 0 ? bytes : bytes + (MEDIA_WIRE.recordAlign - rem)
}

/** Encodes one 8-byte aligned media command record with zero prefix flags for `LogicalAppend`. */
export function encodeMediaCommand(
  opcode: MediaCommandOpcode,
  requestId: number,
  meta: Record<string, unknown> = {},
  binary?: Uint8Array,
): Uint8Array {
  const code: number = opcode
  if (!VALID_COMMAND_OPCODES.has(code) || code === GPU_CHUNK_OPCODE)
    throw new GpuProtocolError("Invalid media command opcode")
  if (!Number.isInteger(requestId) || requestId <= 0 || requestId > 0xffffffff)
    throw new GpuProtocolError("Media command requestId must be a nonzero u32")
  const metaBytes = encoder.encode(JSON.stringify(meta))
  const binaryLength = binary ? binary.byteLength : 0
  const totalLength = alignUp8(
    MEDIA_WIRE.commandEnvelopeBytes + metaBytes.byteLength + binaryLength,
  )
  const record = new Uint8Array(totalLength)
  const view = new DataView(record.buffer, record.byteOffset, totalLength)
  view.setUint32(0, opcode & 0xffff, true)
  view.setUint32(MEDIA_WIRE.lengthOffset, totalLength, true)
  view.setUint32(MEDIA_WIRE.commandRequestIdOffset, requestId >>> 0, true)
  view.setUint32(MEDIA_WIRE.commandMetaLengthOffset, metaBytes.byteLength >>> 0, true)
  view.setUint32(MEDIA_WIRE.commandBinaryLengthOffset, binaryLength >>> 0, true)
  view.setUint32(MEDIA_WIRE.commandReservedOffset, 0, true)
  record.set(metaBytes, MEDIA_WIRE.commandEnvelopeBytes)
  if (binary && binaryLength > 0)
    record.set(binary, MEDIA_WIRE.commandEnvelopeBytes + metaBytes.byteLength)
  return record
}

/** Decodes one framed command record produced by `LogicalReader`. */
export function decodeMediaCommand(record: Uint8Array): DecodedMediaCommand {
  const total = record.byteLength
  if (total < MEDIA_WIRE.commandEnvelopeBytes || total % MEDIA_WIRE.recordAlign !== 0)
    throw new GpuProtocolError("Truncated or unaligned media command")
  const view = new DataView(record.buffer, record.byteOffset, total)
  const prefix = view.getUint32(0, true)
  const opcode = prefix & 0xffff
  if (prefix >>> 16 !== 0 || !VALID_COMMAND_OPCODES.has(opcode))
    throw new GpuProtocolError("Unknown media command opcode or nonzero flags")
  if (view.getUint32(MEDIA_WIRE.lengthOffset, true) !== total)
    throw new GpuProtocolError("Media command length mismatch")
  const requestId = view.getUint32(MEDIA_WIRE.commandRequestIdOffset, true)
  if (requestId === 0) throw new GpuProtocolError("Media command requestId must be nonzero")
  const metaLength = view.getUint32(MEDIA_WIRE.commandMetaLengthOffset, true)
  const binaryLength = view.getUint32(MEDIA_WIRE.commandBinaryLengthOffset, true)
  if (view.getUint32(MEDIA_WIRE.commandReservedOffset, true) !== 0)
    throw new GpuProtocolError("Nonzero reserved field in media command")
  const payloadAvailable = total - MEDIA_WIRE.commandEnvelopeBytes
  if (metaLength > payloadAvailable || binaryLength > payloadAvailable - metaLength)
    throw new GpuProtocolError("Media command payload lengths exceed record")
  if (alignUp8(MEDIA_WIRE.commandEnvelopeBytes + metaLength + binaryLength) !== total)
    throw new GpuProtocolError("Media command padding exceeds alignment")
  const metaSlice = new Uint8Array(
    record.buffer,
    record.byteOffset + MEDIA_WIRE.commandEnvelopeBytes,
    metaLength,
  )
  let parsed: unknown
  try {
    parsed = JSON.parse(decoder.decode(metaSlice))
  } catch {
    throw new GpuProtocolError("Invalid media command JSON metadata")
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw new GpuProtocolError("Media command metadata must be an object")
  const binary = new Uint8Array(
    record.buffer,
    record.byteOffset + MEDIA_WIRE.commandEnvelopeBytes + metaLength,
    binaryLength,
  )
  return {
    opcode: opcode as MediaCommandOpcode,
    requestId,
    meta: parsed as Record<string, unknown>,
    binary,
  }
}

/** Encodes one 8-byte aligned completion record for the reply `RecordRing`. */
export function encodeMediaReply(input: EncodeMediaReplyInput, maxBytes: number): Uint8Array {
  if (!VALID_REPLY_OPCODES.has(input.opcode))
    throw new GpuProtocolError("Invalid media reply opcode")
  const metaBytes = encoder.encode(JSON.stringify(input.meta ?? {}))
  const totalLength = alignUp8(MEDIA_WIRE.replyEnvelopeBytes + metaBytes.byteLength)
  if (totalLength > maxBytes) throw new GpuResourceError("Media reply exceeds ring capacity")
  const record = new Uint8Array(totalLength)
  const view = new DataView(record.buffer, record.byteOffset, totalLength)
  const disposition = input.retryDisposition ?? RetryDisposition.NONE
  view.setUint32(0, (input.opcode & 0xffff) | ((disposition & 0xffff) << 16), true)
  view.setUint32(MEDIA_WIRE.lengthOffset, totalLength, true)
  view.setUint32(MEDIA_WIRE.replyRequestIdOffset, input.requestId >>> 0, true)
  view.setInt32(MEDIA_WIRE.replyStatusOffset, input.status | 0, true)
  view.setUint32(MEDIA_WIRE.replyMetaLengthOffset, metaBytes.byteLength >>> 0, true)
  view.setUint32(MEDIA_WIRE.replyReleasedSlotOffset, (input.releasedArenaSlot ?? 0) >>> 0, true)
  view.setUint32(MEDIA_WIRE.replyReleasedGenOffset, (input.releasedArenaGen ?? 0) >>> 0, true)
  view.setUint32(MEDIA_WIRE.replyReservedOffset, 0, true)
  record.set(metaBytes, MEDIA_WIRE.replyEnvelopeBytes)
  return record
}

/** Decodes one framed reply record drained from `completions()`. */
function decodeMediaReply(record: Uint8Array): DecodedMediaReply {
  const total = record.byteLength
  if (total < MEDIA_WIRE.replyEnvelopeBytes || total % MEDIA_WIRE.recordAlign !== 0)
    throw new GpuProtocolError("Truncated or unaligned media reply")
  const view = new DataView(record.buffer, record.byteOffset, total)
  const prefix = view.getUint32(0, true)
  const opcode = prefix & 0xffff
  const retryDisposition = (prefix >>> 16) as RetryDisposition
  if (!VALID_REPLY_OPCODES.has(opcode)) throw new GpuProtocolError("Unknown media reply opcode")
  if (view.getUint32(MEDIA_WIRE.lengthOffset, true) !== total)
    throw new GpuProtocolError("Media reply length mismatch")
  const requestId = view.getUint32(MEDIA_WIRE.replyRequestIdOffset, true)
  const status = view.getInt32(MEDIA_WIRE.replyStatusOffset, true)
  const metaLength = view.getUint32(MEDIA_WIRE.replyMetaLengthOffset, true)
  const releasedArenaSlot = view.getUint32(MEDIA_WIRE.replyReleasedSlotOffset, true)
  const releasedArenaGen = view.getUint32(MEDIA_WIRE.replyReleasedGenOffset, true)
  if (metaLength > total - MEDIA_WIRE.replyEnvelopeBytes)
    throw new GpuProtocolError("Media reply metadata length exceeds record")
  const metaSlice = new Uint8Array(
    record.buffer,
    record.byteOffset + MEDIA_WIRE.replyEnvelopeBytes,
    metaLength,
  )
  const parsed = JSON.parse(decoder.decode(metaSlice)) as Record<string, unknown>
  return {
    opcode: opcode as MediaReplyOpcode,
    retryDisposition,
    requestId,
    status,
    releasedArenaSlot,
    releasedArenaGen,
    meta: parsed,
  }
}

/** Decodes all concatenated reply records drained by a single `completions()` call. */
export function decodeMediaReplies(bytes: Uint8Array, written: number): DecodedMediaReply[] {
  const results: DecodedMediaReply[] = []
  let offset = 0
  while (offset < written) {
    if (written - offset < MEDIA_WIRE.replyEnvelopeBytes)
      throw new GpuProtocolError("Truncated completion buffer")
    const view = new DataView(
      bytes.buffer,
      bytes.byteOffset + offset,
      MEDIA_WIRE.replyEnvelopeBytes,
    )
    const length = view.getUint32(MEDIA_WIRE.lengthOffset, true)
    if (length < MEDIA_WIRE.replyEnvelopeBytes || length > written - offset)
      throw new GpuProtocolError("Invalid completion record length")
    results.push(decodeMediaReply(new Uint8Array(bytes.buffer, bytes.byteOffset + offset, length)))
    offset += length
  }
  return results
}
