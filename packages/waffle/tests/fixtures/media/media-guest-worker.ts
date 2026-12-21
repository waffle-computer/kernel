import { createMediaGuest } from "../../../browser/media/guest.js"
import {
  MEDIA_ARENA_LAYOUT,
  MEDIA_ERRNO,
  MediaCodecKind,
  MediaCommandOpcode,
  MediaReadFlag,
  MediaReplyOpcode,
  type MediaArenaHandle,
  type MediaConnection,
} from "../../../browser/media/protocol.js"
import {
  decodeMediaReplies,
  encodeMediaCommand,
  type DecodedMediaReply,
} from "../../../browser/media/wire.js"

/** @browserEntry */
const scope = globalThis as unknown as {
  postMessage(message: unknown): void
  onmessage: ((event: MessageEvent) => void) | null
}

class WorkerGuestClient {
  readonly memory = new WebAssembly.Memory({ initial: 16 })
  readonly imports: Record<string, (...args: never[]) => number>
  readonly connId: number
  readonly #guest: ReturnType<typeof createMediaGuest>
  #reqId = 1

  constructor(connection: MediaConnection) {
    this.#guest = createMediaGuest(
      connection,
      () => this.memory,
      () => {},
    )
    this.imports = this.#guest.imports.runtime_media as Record<string, (...args: never[]) => number>
    const openStatus = this.imports.open!(0 as never, 64 as never)
    if (openStatus !== 0) throw new Error(`runtime_media.open failed: ${openStatus}`)
    this.connId = new DataView(this.memory.buffer, 64, 4).getUint32(0, true)
  }

  send(opcode: MediaCommandOpcode, meta: Record<string, unknown>, binary?: Uint8Array): number {
    const requestId = this.#reqId++
    const bytes = encodeMediaCommand(opcode, requestId, meta, binary)
    const ptr = 4096
    new Uint8Array(this.memory.buffer, ptr, bytes.byteLength).set(bytes)
    const st = this.imports.append!(this.connId as never, ptr as never, bytes.byteLength as never)
    if (st !== 0) throw new Error(`runtime_media.append failed: ${st}`)
    return requestId
  }

  waitReplies(timeoutMs = 5000): DecodedMediaReply[] {
    const bufPtr = 65536
    const bufLen = 65536
    const writtenPtr = 128
    const timeoutNs = BigInt(timeoutMs) * 1_000_000n
    const st = this.imports.completions!(
      this.connId as never,
      bufPtr as never,
      bufLen as never,
      timeoutNs as never,
      writtenPtr as never,
    )
    if (st !== 0) throw new Error(`runtime_media.completions failed: ${st}`)
    const written = new DataView(this.memory.buffer, writtenPtr, 4).getUint32(0, true)
    if (written === 0) return []
    return decodeMediaReplies(new Uint8Array(this.memory.buffer, bufPtr, written), written)
  }

  awaitMatching(
    predicate: (reply: DecodedMediaReply) => boolean,
    stash: DecodedMediaReply[],
    label: string,
  ): DecodedMediaReply {
    const deadline = Date.now() + 8000
    for (;;) {
      const idx = stash.findIndex(predicate)
      if (idx >= 0) return stash.splice(idx, 1)[0]!
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`)
      const incoming = this.waitReplies(200)
      for (const item of incoming) stash.push(item)
    }
  }

  arenaWrite(data: Uint8Array): MediaArenaHandle {
    const slotPtr = 256
    const srcPtr = 131072
    new Uint8Array(this.memory.buffer, srcPtr, data.byteLength).set(data)
    const st = this.imports.arena_write!(
      this.connId as never,
      slotPtr as never,
      srcPtr as never,
      data.byteLength as never,
    )
    if (st !== 0) throw new Error(`runtime_media.arena_write failed: ${st}`)
    const view = new DataView(this.memory.buffer, slotPtr, MEDIA_ARENA_LAYOUT.handleBytes)
    return {
      slotId: view.getUint32(0, true),
      generation: view.getUint32(4, true),
      offset: view.getUint32(8, true),
      length: view.getUint32(12, true),
    }
  }

  arenaRead(handle: MediaArenaHandle): Uint8Array {
    const handlePtr = 512
    const dstPtr = 262144
    const view = new DataView(this.memory.buffer, handlePtr, MEDIA_ARENA_LAYOUT.handleBytes)
    view.setUint32(0, handle.slotId, true)
    view.setUint32(4, handle.generation, true)
    view.setUint32(8, handle.offset, true)
    view.setUint32(12, handle.length, true)
    const st = this.imports.arena_read!(
      this.connId as never,
      handlePtr as never,
      dstPtr as never,
      handle.length as never,
    )
    if (st !== 0) throw new Error(`runtime_media.arena_read failed: ${st}`)
    const out = new Uint8Array(handle.length)
    out.set(new Uint8Array(this.memory.buffer, dstPtr, handle.length))
    return out
  }

  close(): void {
    this.imports.close!(this.connId as never)
    this.#guest.dispose()
  }
}

function runUnsupportedProbe(client: WorkerGuestClient, stash: DecodedMediaReply[]): number {
  const reqId = client.send(MediaCommandOpcode.PROBE, {
    kind: MediaCodecKind.VIDEO_DECODER,
    config: { codec: "avc1.DEAD00", codedWidth: 64, codedHeight: 64 },
  })
  const reply = client.awaitMatching((r) => r.requestId === reqId, stash, "unsupported probe")
  if (reply.status !== MEDIA_ERRNO.notsup)
    throw new Error(
      `Expected -ENOTSUP (${MEDIA_ERRNO.notsup}) for bogus codec, got ${reply.status}`,
    )
  return reply.status
}

function runOpusRoundtrip(client: WorkerGuestClient, stash: DecodedMediaReply[]) {
  const encProbeId = client.send(MediaCommandOpcode.PROBE, {
    kind: MediaCodecKind.AUDIO_ENCODER,
    config: { codec: "opus", sampleRate: 48000, numberOfChannels: 2, bitrate: 64000 },
  })
  const encProbe = client.awaitMatching((r) => r.requestId === encProbeId, stash, "opus enc probe")
  const decProbeId = client.send(MediaCommandOpcode.PROBE, {
    kind: MediaCodecKind.AUDIO_DECODER,
    config: { codec: "opus", sampleRate: 48000, numberOfChannels: 2 },
  })
  const decProbe = client.awaitMatching((r) => r.requestId === decProbeId, stash, "opus dec probe")
  if (encProbe.status !== 0 || decProbe.status !== 0) {
    return { supported: false, encodedChunks: 0, decodedSamples: 0 }
  }

  const openEncReq = client.send(MediaCommandOpcode.CODEC_OPEN, {
    kind: MediaCodecKind.AUDIO_ENCODER,
    config: { codec: "opus", sampleRate: 48000, numberOfChannels: 2, bitrate: 64000 },
  })
  const encId = Number(
    client.awaitMatching((r) => r.requestId === openEncReq, stash, "open opus enc").meta.codecId,
  )

  // Generate 960 frames (20 ms at 48 kHz) of stereo f32 sine wave.
  const frames = 960
  const channels = 2
  const pcm = new Float32Array(frames * channels)
  for (let i = 0; i < frames; i++) {
    const sample = Math.sin((2 * Math.PI * 440 * i) / 48000) * 0.5
    pcm[i * 2] = sample
    pcm[i * 2 + 1] = sample
  }
  const pcmBytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength)
  const handle = client.arenaWrite(pcmBytes)
  const subReq = client.send(MediaCommandOpcode.SUBMIT_FRAME, {
    codecId: encId,
    format: "f32",
    sampleRate: 48000,
    numberOfFrames: frames,
    numberOfChannels: channels,
    timestamp: 0,
    ...handle,
  })
  const subAck = client.awaitMatching((r) => r.requestId === subReq, stash, "opus submit")
  if (subAck.status !== 0) throw new Error(`Opus submit failed: ${subAck.status}`)

  const flushEncReq = client.send(MediaCommandOpcode.FLUSH, { codecId: encId })
  const flushEncReply = client.awaitMatching(
    (r) => r.requestId === flushEncReq,
    stash,
    "opus flush",
  )
  if (flushEncReply.status !== 0) throw new Error(`Opus flush failed: ${flushEncReply.status}`)

  const encodedChunks: {
    bytes: Uint8Array
    type: "key" | "delta"
    timestamp: number
    desc?: string
  }[] = []
  for (let i = stash.length - 1; i >= 0; i--) {
    const item = stash[i]!
    if (item.opcode !== MediaReplyOpcode.OUTPUT_CHUNK || Number(item.meta.codecId) !== encId)
      continue
    stash.splice(i, 1)
    const bytes = client.arenaRead({
      slotId: Number(item.meta.slotId),
      generation: Number(item.meta.generation),
      offset: Number(item.meta.offset),
      length: Number(item.meta.byteLength),
    })
    encodedChunks.unshift({
      bytes,
      type: item.meta.chunkType === "key" ? "key" : "delta",
      timestamp: Number(item.meta.timestamp),
      desc:
        typeof item.meta.decoderConfigDescription === "string"
          ? item.meta.decoderConfigDescription
          : undefined,
    })
  }
  if (encodedChunks.length === 0) throw new Error("Opus encoder emitted zero chunks")

  const decConfig: Record<string, unknown> = {
    codec: "opus",
    sampleRate: 48000,
    numberOfChannels: 2,
  }
  if (encodedChunks[0]!.desc) decConfig.descriptionBase64 = encodedChunks[0]!.desc

  const openDecReq = client.send(MediaCommandOpcode.CODEC_OPEN, {
    kind: MediaCodecKind.AUDIO_DECODER,
    config: decConfig,
  })
  const decId = Number(
    client.awaitMatching((r) => r.requestId === openDecReq, stash, "open opus dec").meta.codecId,
  )

  for (const chunk of encodedChunks) {
    const req = client.send(
      MediaCommandOpcode.SUBMIT_CHUNK,
      { codecId: decId, chunkType: chunk.type, timestamp: chunk.timestamp },
      chunk.bytes,
    )
    const ack = client.awaitMatching((r) => r.requestId === req, stash, "opus dec submit")
    if (ack.status !== 0) throw new Error(`Opus decode submit failed: ${ack.status}`)
  }
  const flushDecReq = client.send(MediaCommandOpcode.FLUSH, { codecId: decId })
  const flushDecAck = client.awaitMatching(
    (r) => r.requestId === flushDecReq,
    stash,
    "opus dec flush",
  )
  if (flushDecAck.status !== 0) throw new Error(`Opus dec flush failed: ${flushDecAck.status}`)

  let decodedSamples = 0
  let audioFormat = ""
  for (let i = stash.length - 1; i >= 0; i--) {
    const item = stash[i]!
    if (item.opcode !== MediaReplyOpcode.OUTPUT_AUDIO_DATA || Number(item.meta.codecId) !== decId)
      continue
    stash.splice(i, 1)
    audioFormat = String(item.meta.format)
    const readReq = client.send(MediaCommandOpcode.READ_FRAME, {
      codecId: decId,
      outputId: item.meta.outputId,
      planeIndex: 0,
      flags: MediaReadFlag.AUTO_RELEASE,
    })
    const readDone = client.awaitMatching((r) => r.requestId === readReq, stash, "opus read")
    if (readDone.status !== 0) throw new Error(`Opus READ_FRAME failed: ${readDone.status}`)
    const audioBytes = client.arenaRead({
      slotId: Number(readDone.meta.slotId),
      generation: Number(readDone.meta.generation),
      offset: Number(readDone.meta.offset),
      length: Number(readDone.meta.length),
    })
    decodedSamples += audioBytes.byteLength
  }

  client.send(MediaCommandOpcode.CODEC_CLOSE, { codecId: encId })
  client.send(MediaCommandOpcode.CODEC_CLOSE, { codecId: decId })
  return { supported: true, encodedChunks: encodedChunks.length, decodedSamples, audioFormat }
}

function runVideoRoundtrip(
  client: WorkerGuestClient,
  stash: DecodedMediaReply[],
  stripOnly: boolean,
) {
  const candidates = ["vp8", "vp09.00.10.08", "avc1.42001F"]
  let selectedCodec: string | undefined
  for (const codec of candidates) {
    const pEnc = client.send(MediaCommandOpcode.PROBE, {
      kind: MediaCodecKind.VIDEO_ENCODER,
      config: { codec, width: 128, height: 128, bitrate: 300_000, framerate: 30 },
    })
    const encRes = client.awaitMatching((r) => r.requestId === pEnc, stash, `probe enc ${codec}`)
    const pDec = client.send(MediaCommandOpcode.PROBE, {
      kind: MediaCodecKind.VIDEO_DECODER,
      config: { codec, codedWidth: 128, codedHeight: 128 },
    })
    const decRes = client.awaitMatching((r) => r.requestId === pDec, stash, `probe dec ${codec}`)
    if (encRes.status === 0 && decRes.status === 0) {
      selectedCodec = codec
      break
    }
  }
  if (!selectedCodec) {
    return { supported: false, codec: null, format: null, readBytes: 0, fullFrameErrno: 0 }
  }

  const width = 128
  const height = 128
  const openEncReq = client.send(MediaCommandOpcode.CODEC_OPEN, {
    kind: MediaCodecKind.VIDEO_ENCODER,
    config: { codec: selectedCodec, width, height, bitrate: 300_000, framerate: 30 },
  })
  const encId = Number(
    client.awaitMatching((r) => r.requestId === openEncReq, stash, "open video enc").meta.codecId,
  )

  // Construct 128x128 I420 frame (24,576 bytes).
  const ySize = width * height
  const uvSize = (width / 2) * (height / 2)
  const i420 = new Uint8Array(ySize + uvSize * 2)
  i420.fill(0x80)
  i420.fill(0xeb, 0, ySize)
  const upHandle = client.arenaWrite(i420)
  const subReq = client.send(MediaCommandOpcode.SUBMIT_FRAME, {
    codecId: encId,
    format: "I420",
    codedWidth: width,
    codedHeight: height,
    timestamp: 0,
    keyFrame: true,
    ...upHandle,
  })
  const subAck = client.awaitMatching((r) => r.requestId === subReq, stash, "video enc submit")
  if (subAck.status !== 0) throw new Error(`Video submit failed: ${subAck.status}`)

  const flushEncReq = client.send(MediaCommandOpcode.FLUSH, { codecId: encId })
  const flushEnc = client.awaitMatching(
    (r) => r.requestId === flushEncReq,
    stash,
    "video enc flush",
  )
  if (flushEnc.status !== 0) throw new Error(`Video enc flush failed: ${flushEnc.status}`)

  const chunkReply = client.awaitMatching(
    (r) => r.opcode === MediaReplyOpcode.OUTPUT_CHUNK && Number(r.meta.codecId) === encId,
    stash,
    "encoded video chunk",
  )
  const encodedBytes = client.arenaRead({
    slotId: Number(chunkReply.meta.slotId),
    generation: Number(chunkReply.meta.generation),
    offset: Number(chunkReply.meta.offset),
    length: Number(chunkReply.meta.byteLength),
  })

  const decConfig: Record<string, unknown> = {
    codec: selectedCodec,
    codedWidth: width,
    codedHeight: height,
  }
  if (typeof chunkReply.meta.decoderConfigDescription === "string") {
    decConfig.descriptionBase64 = chunkReply.meta.decoderConfigDescription
  }
  const openDecReq = client.send(MediaCommandOpcode.CODEC_OPEN, {
    kind: MediaCodecKind.VIDEO_DECODER,
    config: decConfig,
  })
  const decId = Number(
    client.awaitMatching((r) => r.requestId === openDecReq, stash, "open video dec").meta.codecId,
  )

  const decSubReq = client.send(
    MediaCommandOpcode.SUBMIT_CHUNK,
    { codecId: decId, chunkType: "key", timestamp: 0 },
    encodedBytes,
  )
  const decSubAck = client.awaitMatching(
    (r) => r.requestId === decSubReq,
    stash,
    "video dec submit",
  )
  if (decSubAck.status !== 0) throw new Error(`Video dec submit failed: ${decSubAck.status}`)
  const decFlushReq = client.send(MediaCommandOpcode.FLUSH, { codecId: decId })
  const decFlushAck = client.awaitMatching(
    (r) => r.requestId === decFlushReq,
    stash,
    "video dec flush",
  )
  if (decFlushAck.status !== 0) throw new Error(`Video dec flush failed: ${decFlushAck.status}`)

  const frameReply = client.awaitMatching(
    (r) => r.opcode === MediaReplyOpcode.OUTPUT_VIDEO_FRAME && Number(r.meta.codecId) === decId,
    stash,
    "decoded video frame",
  )
  const outputId = Number(frameReply.meta.outputId)
  const format = String(frameReply.meta.format)

  let fullFrameErrno = 0
  let readBytes = 0
  let layoutCount = 0
  let validLayout = false
  let nonZeroPixels = 0
  const checkLayout = (rawLayout: unknown): boolean => {
    if (!Array.isArray(rawLayout) || rawLayout.length === 0) return false
    for (const item of rawLayout) {
      if (typeof item !== "object" || item === null) return false
      const plane = item as { offset?: unknown; stride?: unknown }
      if (
        typeof plane.offset !== "number" ||
        typeof plane.stride !== "number" ||
        plane.offset < 0 ||
        plane.stride <= 0
      )
        return false
    }
    return true
  }
  const countBrightPixels = (bytes: Uint8Array, rows: number): number => {
    let count = 0
    if (format === "BGRX" || format === "BGRA" || format === "RGBA" || format === "RGBX") {
      // Check actual color channels (0, 1, 2), never the unused X/alpha byte at index + 3.
      for (let i = 0; i + 3 < bytes.byteLength; i += 4) {
        if (bytes[i]! > 180 && bytes[i + 1]! > 180 && bytes[i + 2]! > 180) count++
      }
      return count
    }
    // Planar YUV (I420 / NV12 / I422 / I444 / I420A): check actual Y luma plane samples.
    const yLimit = Math.min(width * rows, bytes.byteLength)
    for (let i = 0; i < yLimit; i++) {
      if (bytes[i]! > 180) count++
    }
    return count
  }
  if (stripOnly) {
    // Full-frame read must return exact -EFBIG against the deliberately small downloadArena!
    const fullReq = client.send(MediaCommandOpcode.READ_FRAME, {
      codecId: decId,
      outputId,
      flags: MediaReadFlag.NONE,
    })
    const fullReply = client.awaitMatching((r) => r.requestId === fullReq, stash, "full frame fbig")
    fullFrameErrno = fullReply.status

    // Read four 32-row strips cleanly via rect, validating layout and pixels on EVERY strip!
    validLayout = true
    for (let strip = 0; strip < 4; strip++) {
      const stripReq = client.send(MediaCommandOpcode.READ_FRAME, {
        codecId: decId,
        outputId,
        rect: { x: 0, y: strip * 32, width, height: 32 },
        flags: strip === 3 ? MediaReadFlag.AUTO_RELEASE : MediaReadFlag.NONE,
      })
      const stripReply = client.awaitMatching(
        (r) => r.requestId === stripReq,
        stash,
        `strip ${strip}`,
      )
      if (stripReply.status !== 0)
        throw new Error(`Strip ${strip} READ_FRAME failed: ${stripReply.status}`)
      const bytes = client.arenaRead({
        slotId: Number(stripReply.meta.slotId),
        generation: Number(stripReply.meta.generation),
        offset: Number(stripReply.meta.offset),
        length: Number(stripReply.meta.length),
      })
      readBytes += bytes.byteLength
      const stripBright = countBrightPixels(bytes, 32)
      if (stripBright <= 0) throw new Error(`Strip ${strip} decoded zero bright luma/RGB pixels`)
      nonZeroPixels += stripBright
      layoutCount = Array.isArray(stripReply.meta.layout) ? stripReply.meta.layout.length : 0
      validLayout = validLayout && checkLayout(stripReply.meta.layout)
    }
  } else {
    const readReq = client.send(MediaCommandOpcode.READ_FRAME, {
      codecId: decId,
      outputId,
      flags: MediaReadFlag.AUTO_RELEASE,
    })
    const readReply = client.awaitMatching((r) => r.requestId === readReq, stash, "video read")
    if (readReply.status !== 0) throw new Error(`Video READ_FRAME failed: ${readReply.status}`)
    const bytes = client.arenaRead({
      slotId: Number(readReply.meta.slotId),
      generation: Number(readReply.meta.generation),
      offset: Number(readReply.meta.offset),
      length: Number(readReply.meta.length),
    })
    readBytes = bytes.byteLength
    nonZeroPixels = countBrightPixels(bytes, height)
    layoutCount = Array.isArray(readReply.meta.layout) ? readReply.meta.layout.length : 0
    validLayout = checkLayout(readReply.meta.layout)
  }

  client.send(MediaCommandOpcode.CODEC_CLOSE, { codecId: encId })
  client.send(MediaCommandOpcode.CODEC_CLOSE, { codecId: decId })
  return {
    supported: true,
    codec: selectedCodec,
    format,
    readBytes,
    layoutCount,
    validLayout,
    nonZeroPixels,
    fullFrameErrno,
  }
}

scope.onmessage = (event: MessageEvent) => {
  const payload = event.data as {
    readonly connection: MediaConnection
    readonly mode: "main" | "strip"
  }
  try {
    const client = new WorkerGuestClient(payload.connection)
    const stash: DecodedMediaReply[] = []
    try {
      if (payload.mode === "strip") {
        const stripResult = runVideoRoundtrip(client, stash, true)
        scope.postMessage({ ok: true, stripResult })
      } else {
        const unsupportedErrno = runUnsupportedProbe(client, stash)
        const opus = runOpusRoundtrip(client, stash)
        const video = runVideoRoundtrip(client, stash, false)
        scope.postMessage({ ok: true, unsupportedErrno, opus, video })
      }
    } finally {
      client.close()
    }
  } catch (error) {
    scope.postMessage({
      ok: false,
      error: error instanceof Error ? (error.stack ?? error.message) : String(error),
    })
  }
}
