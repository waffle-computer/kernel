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
/** Enough that the program has to release frames before the decoder takes the last chunks. */
const CHUNKS = MEDIA_LIMITS.maxHeldOutputsUnbounded * 2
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
  for (let index = 0; index < CHUNKS; index++) encodeFrame(client, stash, codecId, index)
  flushCodec(client, stash, codecId)
  let description: string | undefined
  const chunks = []
  for (let index = 0; index < CHUNKS; index++) {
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
 * Sends chunks as fast as the decoder takes them and holds frames until it is refused for them.
 * Every chunk the service accepts must come back as a frame, however fast the decoder is and
 * however many chunks it needs before the first one.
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
  const isOwn = (r: DecodedMediaReply, opcode: MediaReplyOpcode) =>
    r.opcode === opcode && Number(r.meta.codecId) === codecId
  const isFrame = (r: DecodedMediaReply) => isOwn(r, MediaReplyOpcode.OUTPUT_VIDEO_FRAME)
  const held: number[] = []
  let delivered = 0
  const take = (frame: DecodedMediaReply) => {
    held.push(Number(frame.meta.outputId))
    delivered++
  }
  /** After `EAGAIN`: gives a frame back if it holds too many, else waits for a frame or for room. */
  const makeRoom = () => {
    if (held.length >= MEDIA_LIMITS.maxHeldOutputsUnbounded) {
      client.send(MediaCommandOpcode.RELEASE_FRAME, { codecId, outputId: held.shift()! })
      return
    }
    const next = client.awaitMatching(
      (r) => isFrame(r) || isOwn(r, MediaReplyOpcode.CODEC_READY),
      stash,
      "a frame or room for input",
    )
    if (isFrame(next)) take(next)
  }

  let accepted = 0
  for (const chunk of video.chunks) {
    for (;;) {
      const request = client.send(
        MediaCommandOpcode.SUBMIT_CHUNK,
        { codecId, chunkType: chunk.chunkType, timestamp: chunk.timestamp },
        chunk.bytes,
      )
      const { status } = client.awaitMatching(
        (r) => r.requestId === request,
        stash,
        "decoder input",
      )
      if (status === 0) break
      if (status !== MEDIA_ERRNO.again) throw new Error(`Decoder input failed: ${status}`)
      makeRoom()
    }
    accepted++
  }
  flushCodec(client, stash, codecId)
  for (const reply of stash.splice(0)) {
    if (isOwn(reply, MediaReplyOpcode.CODEC_ERROR)) {
      throw new Error(`The decoder failed: ${JSON.stringify(reply.meta)}`)
    }
    if (isFrame(reply)) take(reply)
  }
  client.send(MediaCommandOpcode.CODEC_CLOSE, { codecId })
  return { supported: true, accepted, delivered }
}
