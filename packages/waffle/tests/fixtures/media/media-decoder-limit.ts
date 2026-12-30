import {
  MEDIA_ERRNO,
  MEDIA_LIMITS,
  MediaCodecKind,
  MediaCommandOpcode,
  MediaReplyOpcode,
} from "../../../browser/media/protocol.js"
import type { DecodedMediaReply } from "../../../browser/media/wire.js"
import type { WorkerGuestClient } from "./media-guest-client.js"

const WIDTH = 128
const HEIGHT = 128
/** One less than the limit: the most a program can hold and still send input. */
const HELD_FRAMES = MEDIA_LIMITS.maxHeldOutputsUnbounded - 1
const BURST_CHUNKS = MEDIA_LIMITS.maxHeldOutputsUnbounded
const FRAME_US = 33_333

interface EncodedVideo {
  readonly description: string | undefined
  readonly chunks: readonly {
    readonly bytes: Uint8Array
    readonly chunkType: string
    readonly timestamp: number
  }[]
}

function openCodec(
  client: WorkerGuestClient,
  stash: DecodedMediaReply[],
  kind: MediaCodecKind,
  config: Record<string, unknown>,
): number {
  const request = client.send(MediaCommandOpcode.CODEC_OPEN, { kind, config })
  const reply = client.awaitMatching((r) => r.requestId === request, stash, "open codec")
  if (reply.status !== 0) throw new Error(`Opening a codec failed: ${reply.status}`)
  return Number(reply.meta.codecId)
}

function flushCodec(client: WorkerGuestClient, stash: DecodedMediaReply[], codecId: number): void {
  const request = client.send(MediaCommandOpcode.FLUSH, { codecId })
  const reply = client.awaitMatching((r) => r.requestId === request, stash, "flush")
  if (reply.status !== 0) throw new Error(`Flush failed: ${reply.status}`)
}

function encodeFrame(
  client: WorkerGuestClient,
  stash: DecodedMediaReply[],
  codecId: number,
  index: number,
): void {
  const pixels = new Uint8Array((WIDTH * HEIGHT * 3) / 2).fill(0x80)
  pixels.fill(0x40 + index * 4, 0, WIDTH * HEIGHT)
  for (;;) {
    const handle = client.arenaWrite(pixels)
    const request = client.send(MediaCommandOpcode.SUBMIT_FRAME, {
      codecId,
      format: "I420",
      codedWidth: WIDTH,
      codedHeight: HEIGHT,
      timestamp: index * FRAME_US,
      keyFrame: index === 0,
      ...handle,
    })
    const ack = client.awaitMatching((r) => r.requestId === request, stash, "encoder input")
    if (ack.status === 0) return
    if (ack.status !== MEDIA_ERRNO.again) throw new Error(`Encoder input failed: ${ack.status}`)
    stash.push(...client.waitReplies(20))
  }
}

function encodeVideo(
  client: WorkerGuestClient,
  stash: DecodedMediaReply[],
  codec: string,
): EncodedVideo {
  const codecId = openCodec(client, stash, MediaCodecKind.VIDEO_ENCODER, {
    codec,
    width: WIDTH,
    height: HEIGHT,
    bitrate: 300_000,
    framerate: 30,
  })
  const count = HELD_FRAMES + BURST_CHUNKS
  for (let index = 0; index < count; index++) encodeFrame(client, stash, codecId, index)
  flushCodec(client, stash, codecId)
  let description: string | undefined
  const chunks = []
  for (let index = 0; index < count; index++) {
    const { meta } = client.awaitMatching(
      (r) => r.opcode === MediaReplyOpcode.OUTPUT_CHUNK && Number(r.meta.codecId) === codecId,
      stash,
      "encoded chunk",
    )
    if (typeof meta.decoderConfigDescription === "string") {
      description = meta.decoderConfigDescription
    }
    chunks.push({
      bytes: client.arenaRead({
        slotId: Number(meta.slotId),
        generation: Number(meta.generation),
        offset: Number(meta.offset),
        length: Number(meta.byteLength),
      }),
      chunkType: String(meta.chunkType),
      timestamp: Number(meta.timestamp),
    })
  }
  client.send(MediaCommandOpcode.CODEC_CLOSE, { codecId })
  return { description, chunks }
}

/**
 * Holds as many decoded frames as a program may while it still sends input, then sends a queue
 * full of chunks. Every chunk the service accepts must come back as a frame.
 */
export function runDecoderPastLimit(
  client: WorkerGuestClient,
  stash: DecodedMediaReply[],
  codec: string,
) {
  const video = encodeVideo(client, stash, codec)
  const codecId = openCodec(client, stash, MediaCodecKind.VIDEO_DECODER, {
    codec,
    codedWidth: WIDTH,
    codedHeight: HEIGHT,
    ...(video.description ? { descriptionBase64: video.description } : {}),
  })
  const submit = (chunk: EncodedVideo["chunks"][number]) =>
    client.send(
      MediaCommandOpcode.SUBMIT_CHUNK,
      { codecId, chunkType: chunk.chunkType, timestamp: chunk.timestamp },
      chunk.bytes,
    )
  const statusOf = (request: number) =>
    client.awaitMatching((r) => r.requestId === request, stash, "decoder input").status
  const isFrame = (r: DecodedMediaReply) =>
    r.opcode === MediaReplyOpcode.OUTPUT_VIDEO_FRAME && Number(r.meta.codecId) === codecId

  const frames: DecodedMediaReply[] = []
  for (const chunk of video.chunks.slice(0, HELD_FRAMES)) {
    const status = statusOf(submit(chunk))
    if (status !== 0) throw new Error(`Decoder input failed: ${status}`)
    frames.push(client.awaitMatching(isFrame, stash, "decoded frame to hold"))
  }
  const requests = video.chunks.slice(HELD_FRAMES).map(submit)
  const statuses = requests.map(statusOf)
  const accepted = statuses.filter((status) => status === 0).length
  if (statuses.some((status) => status !== 0 && status !== MEDIA_ERRNO.again)) {
    throw new Error(`Decoder input failed: ${statuses.join(", ")}`)
  }
  flushCodec(client, stash, codecId)
  for (let index = stash.length - 1; index >= 0; index--) {
    if (stash[index]!.opcode === MediaReplyOpcode.CODEC_ERROR) {
      throw new Error(`The decoder failed: ${JSON.stringify(stash[index]!.meta)}`)
    }
    if (isFrame(stash[index]!)) frames.push(stash.splice(index, 1)[0]!)
  }
  client.send(MediaCommandOpcode.CODEC_CLOSE, { codecId })
  return { supported: true, accepted: HELD_FRAMES + accepted, delivered: frames.length }
}
