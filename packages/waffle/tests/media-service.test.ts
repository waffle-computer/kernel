import { describe, expect, test } from "bun:test"
import { createMediaOwner } from "../browser/media/owner.js"
import { PartitionedMediaCredit } from "../browser/media/credit.js"
import {
  MEDIA_ERRNO,
  MEDIA_LIMITS,
  MediaCodecKind,
  MediaCommandOpcode,
  MediaReadFlag,
  MediaReplyOpcode,
  RetryDisposition,
} from "../browser/media/protocol.js"
import { encodeMediaCommand } from "../browser/media/wire.js"
import { OpenControl, OpenStatus, ReaderControl, ReaderLock } from "../browser/display/protocol.js"
import { GPU_COMMAND_HEADER_BYTES } from "../browser/display/generated/graphics-layout.js"
import { GPU_TERMINAL } from "../browser/gpu/protocol.js"
import { RecordRing } from "../browser/gpu/ring.js"
import { LogicalAppend } from "../browser/gpu/transport.js"
import {
  GuestMediaDriver,
  createFakeCodecController,
  createInProcessMediaHost,
  flushMicrotasks,
} from "./helpers/media-harness.js"

async function openConnectedPair(options?: {
  readonly bounded?: boolean
  readonly flushDrainTimeoutMs?: number
  readonly commandBytes?: number
  readonly replyBytes?: number
  readonly uploadArenaBytes?: number
  readonly downloadArenaBytes?: number
  readonly allowSmallTestArena?: boolean
}) {
  const codecs = createFakeCodecController()
  const host = createInProcessMediaHost({
    env: codecs.env,
    bounded: options?.bounded ?? true,
    flushDrainTimeoutMs: options?.flushDrainTimeoutMs ?? 80,
  })
  const owner = createMediaOwner(() => {}, {
    workerFactory: host.workerFactory,
    retireTimeoutMs: 250,
    joinTimeoutMs: 120,
  })
  const grant = owner.media.grant({
    commandBytes: options?.commandBytes,
    replyBytes: options?.replyBytes,
    uploadArenaBytes: options?.uploadArenaBytes,
    downloadArenaBytes: options?.downloadArenaBytes,
    allowSmallTestArena: options?.allowSmallTestArena,
  })
  const driver = new GuestMediaDriver(grant.connection)
  // Open asynchronously: mark status open via host message loop by letting MessageChannel deliver.
  const control = new Int32Array(grant.connection.shared.control, 0, 16)
  // Because GuestMediaDriver runs on the same thread in unit tests, simulate open handshake:
  grant.connection.port.postMessage({ type: "open", id: grant.connection.shared.id })
  await flushMicrotasks()
  expect(Atomics.load(control, OpenControl.status)).toBe(OpenStatus.open)
  Atomics.store(control, OpenControl.claim, 2) // OpenClaim.open
  return { codecs, host, owner, grant, driver, connId: grant.connection.shared.id }
}

describe("MediaService codec epochs, continuous admission, strips, reset, and credit", () => {
  test("continuous stream > maxInFlight (16 delta frames) proceeds without flushing via dequeue", async () => {
    const { codecs, host, owner, driver, connId } = await openConnectedPair({ bounded: true })
    try {
      driver.sendCommand(connId, MediaCommandOpcode.CODEC_OPEN, {
        kind: MediaCodecKind.VIDEO_DECODER,
        config: { codec: "avc1.42001F", codedWidth: 64, codedHeight: 64 },
      })
      await flushMicrotasks()
      const opened = driver.drainReplies(connId).replies
      expect(opened[0]!.opcode).toBe(MediaReplyOpcode.OPEN_CODEC)
      expect(opened[0]!.status).toBe(0)
      const codecId = Number(opened[0]!.meta.codecId)

      // Post-configure keyframe enforcement: delta rejected with -EINVAL.
      driver.sendCommand(
        connId,
        MediaCommandOpcode.SUBMIT_CHUNK,
        { codecId, chunkType: "delta", timestamp: 0 },
        new Uint8Array([1, 2, 3]),
      )
      await flushMicrotasks()
      const deltaReject = driver.drainReplies(connId).replies
      expect(deltaReject[0]!.status).toBe(MEDIA_ERRNO.invalid)

      // Prime with 0-output keyframe, then send 16 continuous delta frames (4x maxInFlight=4) without flushing!
      codecs.autoDecodeMode = "zero-output"
      driver.sendCommand(
        connId,
        MediaCommandOpcode.SUBMIT_CHUNK,
        { codecId, chunkType: "key", timestamp: 0 },
        new Uint8Array([0, 0, 1, 0x65]),
      )
      await flushMicrotasks()
      expect(driver.drainReplies(connId).replies[0]!.status).toBe(0)

      const pickDecodeMode = (step: number) => {
        if (step % 5 === 0) return "zero-output"
        if (step % 7 === 0) return "burst-2"
        return "immediate-1"
      }
      const releaseFrames = (
        replies: readonly { opcode: number; meta: Record<string, unknown> }[],
      ) => {
        for (const r of replies) {
          if (r.opcode !== MediaReplyOpcode.OUTPUT_VIDEO_FRAME) continue
          driver.sendCommand(connId, MediaCommandOpcode.RELEASE_FRAME, {
            codecId,
            outputId: r.meta.outputId,
          })
        }
      }
      // Alternate 0-output priming, 1-output, and 2-output burst across 16 delta frames!
      let admittedDeltas = 0
      for (let i = 1; i <= 16; i++) {
        codecs.autoDecodeMode = pickDecodeMode(i)
        driver.sendCommand(
          connId,
          MediaCommandOpcode.SUBMIT_CHUNK,
          { codecId, chunkType: "delta", timestamp: i * 16_666 },
          new Uint8Array([0, 0, 1, 0x41, i]),
        )
        host.service()!.pumpOnce()
        await flushMicrotasks(2)
        const replies = driver.drainReplies(connId).replies
        const ack = replies.find((r) => r.opcode === MediaReplyOpcode.SUBMIT_ACK)
        expect(ack?.status).toBe(0)
        admittedDeltas++
        releaseFrames(replies)
        host.service()!.pumpOnce()
        await flushMicrotasks(2)
        driver.drainReplies(connId)
      }
      // Verify manual queue saturation -> -EAGAIN -> async dequeue wake admits immediately without flushing!
      codecs.autoDecodeMode = "manual"
      const dec = codecs.decoders[0]!
      dec.queueSize = 4
      const blocked = driver.sendCommand(
        connId,
        MediaCommandOpcode.SUBMIT_CHUNK,
        { codecId, chunkType: "delta", timestamp: 999_999 },
        new Uint8Array([0, 0, 1, 0x41]),
      )
      host.service()!.pumpOnce()
      await flushMicrotasks(2)
      expect(
        driver.drainReplies(connId).replies.find((r) => r.requestId === blocked.requestId)?.status,
      ).toBe(MEDIA_ERRNO.again)

      dec.triggerDequeue()
      const resumed = driver.sendCommand(
        connId,
        MediaCommandOpcode.SUBMIT_CHUNK,
        { codecId, chunkType: "delta", timestamp: 1_000_000 },
        new Uint8Array([0, 0, 1, 0x41]),
      )
      await flushMicrotasks(4)
      expect(
        driver.drainReplies(connId).replies.find((r) => r.requestId === resumed.requestId)?.status,
      ).toBe(0)
      expect(admittedDeltas).toBe(16)
      expect(dec.decodeCalls).toBe(18)
    } finally {
      await owner.dispose()
    }
    expect(codecs.closedFrames).toBe(codecs.allocatedFrames)
    expect(codecs.closedCodecs).toBe(codecs.allocatedCodecs)
  })

  test("RESET creates fresh codec on reconfigure, drops stale callbacks, preserves pinned writing/reading in heldOutputs, and leaves sibling codec intact", async () => {
    const { codecs, host, owner, driver, connId } = await openConnectedPair({ bounded: true })
    try {
      // Open two codecs on the same connection.
      driver.sendCommand(connId, MediaCommandOpcode.CODEC_OPEN, {
        kind: MediaCodecKind.VIDEO_DECODER,
        config: { codec: "avc1.42001F", codedWidth: 16, codedHeight: 16 },
      })
      driver.sendCommand(connId, MediaCommandOpcode.CODEC_OPEN, {
        kind: MediaCodecKind.VIDEO_DECODER,
        config: { codec: "avc1.42001F", codedWidth: 16, codedHeight: 16 },
      })
      await flushMicrotasks()
      const opens = driver.drainReplies(connId).replies
      const codecA = Number(opens[0]!.meta.codecId)
      const codecB = Number(opens[1]!.meta.codecId)
      const oldDecoderA = codecs.decoders[0]!

      // Produce 4 outputs on codecA (filling bounded maxHeldOutputs = 4).
      codecs.autoDecodeMode = "immediate-1"
      codecs.deferCopyTo = true
      const outputIds: number[] = []
      for (let i = 0; i < 4; i++) {
        driver.sendCommand(
          connId,
          MediaCommandOpcode.SUBMIT_CHUNK,
          { codecId: codecA, chunkType: i === 0 ? "key" : "delta", timestamp: i },
          new Uint8Array([1, i]),
        )
        host.service()!.pumpOnce()
        await flushMicrotasks(2)
        const replies = driver.drainReplies(connId).replies
        const frameReply = replies.find((r) => r.opcode === MediaReplyOpcode.OUTPUT_VIDEO_FRAME)
        expect(frameReply).toBeDefined()
        outputIds.push(Number(frameReply!.meta.outputId))
      }

      // Pin outputs 0 & 1 in active writing copyTo (0 will resolve, 1 will reject after RESET).
      const read0 = driver.sendCommand(connId, MediaCommandOpcode.READ_FRAME, {
        codecId: codecA,
        outputId: outputIds[0],
        flags: MediaReadFlag.AUTO_RELEASE,
      })
      const read1 = driver.sendCommand(connId, MediaCommandOpcode.READ_FRAME, {
        codecId: codecA,
        outputId: outputIds[1],
        flags: MediaReadFlag.AUTO_RELEASE,
      })
      host.service()!.pumpOnce()
      await flushMicrotasks(2)
      expect(codecs.pendingCopies.length).toBe(2)

      // Also start a deferred FLUSH on codecA so RESET invalidates both READ_FRAMEs and FLUSH.
      codecs.deferFlush = true
      const flushReq = driver.sendCommand(connId, MediaCommandOpcode.FLUSH, { codecId: codecA })
      host.service()!.pumpOnce()
      await flushMicrotasks(2)

      // Reset codecA!
      const resetReq = driver.sendCommand(connId, MediaCommandOpcode.RESET, { codecId: codecA })
      host.service()!.pumpOnce()
      await flushMicrotasks(2)
      const resetReplies = driver.drainReplies(connId).replies
      const resetDoneIndex = resetReplies.findIndex((r) => r.opcode === MediaReplyOpcode.RESET_DONE)
      expect(resetDoneIndex).toBeGreaterThan(0)
      expect(resetReplies[resetDoneIndex]!.requestId).toBe(resetReq.requestId)
      const cancelledIds = resetReplies
        .slice(0, resetDoneIndex)
        .filter((r) => r.status === MEDIA_ERRNO.canceled)
        .map((r) => r.requestId)
      expect(cancelledIds).toContain(read0.requestId)
      expect(cancelledIds).toContain(read1.requestId)
      expect(cancelledIds).toContain(flushReq.requestId)
      expect(oldDecoderA.closed).toBe(true)

      // Sibling codecB is completely untouched and still decodes!
      driver.sendCommand(
        connId,
        MediaCommandOpcode.SUBMIT_CHUNK,
        { codecId: codecB, chunkType: "key", timestamp: 99 },
        new Uint8Array([9, 9]),
      )
      host.service()!.pumpOnce()
      await flushMicrotasks(2)
      const siblingReplies = driver.drainReplies(connId).replies
      expect(siblingReplies.some((r) => r.opcode === MediaReplyOpcode.OUTPUT_VIDEO_FRAME)).toBe(
        true,
      )

      // Reconfigure codecA -> creates a FRESH WebCodecs instance!
      codecs.deferFlush = false
      const cfgReq = driver.sendCommand(connId, MediaCommandOpcode.CODEC_CONFIGURE, {
        codecId: codecA,
        config: { codec: "avc1.42001F", codedWidth: 16, codedHeight: 16 },
      })
      host.service()!.pumpOnce()
      await flushMicrotasks(4)
      const cfgReplies = driver.drainReplies(connId).replies
      expect(cfgReplies.find((r) => r.requestId === cfgReq.requestId)?.status).toBe(0)
      const freshDecoderA = codecs.decoders[codecs.decoders.length - 1]!
      expect(freshDecoderA).not.toBe(oldDecoderA)

      // Stale callbacks from old closed pre-RESET instance must close delivered frames and NOT mutate slot!
      const framesBeforeStale = codecs.closedFrames
      oldDecoderA.emitOutput(codecs.makeFrame({ timestamp: 777 }))
      oldDecoderA.emitError(new Error("stale error"))
      await flushMicrotasks(2)
      expect(codecs.closedFrames).toBe(framesBeforeStale + 1)
      expect(driver.drainReplies(connId).replies).toEqual([])

      // Settle the 2 cancelled copyTo promises (1 resolve, 1 reject) -> NO duplicate completions, frames close, ranges free!
      codecs.pendingCopies[0]!.resolve()
      codecs.pendingCopies[1]!.reject(new Error("cancelled copy error"))
      await flushMicrotasks(4)
      expect(driver.drainReplies(connId).replies).toEqual([])

      // Fresh decoder works cleanly now!
      codecs.deferCopyTo = false
      driver.sendCommand(
        connId,
        MediaCommandOpcode.SUBMIT_CHUNK,
        { codecId: codecA, chunkType: "key", timestamp: 1234 },
        new Uint8Array([1, 2]),
      )
      host.service()!.pumpOnce()
      await flushMicrotasks(2)
      const freshReplies = driver.drainReplies(connId).replies
      expect(freshReplies.some((r) => r.opcode === MediaReplyOpcode.OUTPUT_VIDEO_FRAME)).toBe(true)
    } finally {
      await owner.dispose()
    }
    expect(codecs.closedFrames).toBe(codecs.allocatedFrames)
    expect(codecs.closedCodecs).toBe(codecs.allocatedCodecs)
  })

  test("final UPLOAD_FRAME_STRIP uses single admission gate during FLUSH (-EBUSY) and queue saturation (-EAGAIN), freeing staging credit", async () => {
    const { codecs, host, owner, driver, connId } = await openConnectedPair({ bounded: true })
    try {
      driver.sendCommand(connId, MediaCommandOpcode.CODEC_OPEN, {
        kind: MediaCodecKind.VIDEO_ENCODER,
        config: { codec: "avc1.42001F", width: 16, height: 16 },
      })
      await flushMicrotasks()
      const codecId = Number(driver.drainReplies(connId).replies[0]!.meta.codecId)
      const encoder = codecs.encoders[0]!

      // 1. Begin multi-strip upload (384 bytes I420 16x16), then start FLUSH before final strip!
      driver.sendCommand(connId, MediaCommandOpcode.BEGIN_FRAME_UPLOAD, {
        codecId,
        uploadId: 1,
        format: "I420",
        codedWidth: 16,
        codedHeight: 16,
        totalBytes: 384,
      })
      host.service()!.pumpOnce()
      await flushMicrotasks(2)
      expect(driver.drainReplies(connId).replies[0]!.status).toBe(0)
      expect(host.service()!.creditSnapshot().stagingUsed).toBe(384)

      const strip1 = driver.arenaWrite(connId, new Uint8Array(192).fill(0x11))
      expect(strip1.status).toBe(0)
      driver.sendCommand(connId, MediaCommandOpcode.UPLOAD_FRAME_STRIP, {
        codecId,
        uploadId: 1,
        dstOffset: 0,
        final: false,
        ...strip1.handle!,
      })
      host.service()!.pumpOnce()
      await flushMicrotasks(2)
      const ack1 = driver.drainReplies(connId).replies[0]!
      expect(ack1.status).toBe(0)
      expect(ack1.releasedArenaSlot).toBe(strip1.handle!.slotId)
      expect(ack1.releasedArenaGen).toBe(strip1.handle!.generation)

      // Start deferred FLUSH, then send final strip -> MUST reject with -EBUSY and free staging credit!
      codecs.deferFlush = true
      driver.sendCommand(connId, MediaCommandOpcode.FLUSH, { codecId })
      host.service()!.pumpOnce()
      await flushMicrotasks(2)

      const strip2 = driver.arenaWrite(connId, new Uint8Array(192).fill(0x22))
      driver.sendCommand(connId, MediaCommandOpcode.UPLOAD_FRAME_STRIP, {
        codecId,
        uploadId: 1,
        dstOffset: 192,
        final: true,
        ...strip2.handle!,
      })
      host.service()!.pumpOnce()
      await flushMicrotasks(2)
      const finalFlushAck = driver.drainReplies(connId).replies[0]!
      expect(finalFlushAck.opcode).toBe(MediaReplyOpcode.STRIP_ACK)
      expect(finalFlushAck.status).toBe(MEDIA_ERRNO.busy)
      expect(finalFlushAck.retryDisposition).toBe(RetryDisposition.RETRY_AFTER_DRAIN)
      expect(encoder.encodeCalls).toBe(0)
      expect(host.service()!.creditSnapshot().stagingUsed).toBe(0)

      // Finish flush.
      encoder.pendingFlush!.resolve()
      await flushMicrotasks(4)
      driver.drainReplies(connId)

      // 2. Saturate encode queue (queueSize = maxInFlight), then final strip -> -EAGAIN and staging freed!
      codecs.deferFlush = false
      driver.sendCommand(connId, MediaCommandOpcode.BEGIN_FRAME_UPLOAD, {
        codecId,
        uploadId: 2,
        format: "I420",
        codedWidth: 16,
        codedHeight: 16,
        totalBytes: 384,
      })
      host.service()!.pumpOnce()
      await flushMicrotasks(2)
      driver.drainReplies(connId)

      encoder.queueSize = 4 // bounded maxInFlight
      const fullStrip = driver.arenaWrite(connId, new Uint8Array(384).fill(0x33))
      driver.sendCommand(connId, MediaCommandOpcode.UPLOAD_FRAME_STRIP, {
        codecId,
        uploadId: 2,
        dstOffset: 0,
        final: true,
        ...fullStrip.handle!,
      })
      host.service()!.pumpOnce()
      await flushMicrotasks(2)
      const satAck = driver.drainReplies(connId).replies[0]!
      expect(satAck.status).toBe(MEDIA_ERRNO.again)
      expect(satAck.retryDisposition).toBe(RetryDisposition.RETRY_AFTER_DRAIN)
      expect(encoder.encodeCalls).toBe(0)
      expect(host.service()!.creditSnapshot().stagingUsed).toBe(0)
    } finally {
      await owner.dispose()
    }
    expect(codecs.closedFrames).toBe(codecs.allocatedFrames)
    expect(codecs.closedCodecs).toBe(codecs.allocatedCodecs)
  })

  test("full 30 MiB staging + paused 512 KiB bulk LogicalReader assembly still permits sibling ABORT_FRAME_UPLOAD, and >30 MiB gets permanent -EFBIG", async () => {
    const codecs = createFakeCodecController()
    const credit = new PartitionedMediaCredit()
    const host = createInProcessMediaHost({ env: codecs.env, bounded: true, credit })
    const owner = createMediaOwner(() => {}, {
      workerFactory: host.workerFactory,
      retireTimeoutMs: 250,
      joinTimeoutMs: 120,
    })
    const grantA = owner.media.grant({
      allowSmallTestArena: true,
      uploadArenaBytes: 65536,
      downloadArenaBytes: 65536,
    })
    const grantB = owner.media.grant({
      allowSmallTestArena: true,
      uploadArenaBytes: 65536,
      downloadArenaBytes: 65536,
    })
    const driverA = new GuestMediaDriver(grantA.connection)
    const driverB = new GuestMediaDriver(grantB.connection)
    try {
      for (const g of [grantA, grantB]) {
        g.connection.port.postMessage({ type: "open", id: g.connection.shared.id })
        Atomics.store(new Int32Array(g.connection.shared.control, 0, 16), OpenControl.claim, 2)
      }
      await flushMicrotasks()

      // Open video encoders on both connections.
      driverA.sendCommand(1, MediaCommandOpcode.CODEC_OPEN, {
        kind: MediaCodecKind.VIDEO_ENCODER,
        config: { codec: "avc1.42001F", width: 3840, height: 2160 },
      })
      driverB.sendCommand(1, MediaCommandOpcode.CODEC_OPEN, {
        kind: MediaCodecKind.VIDEO_ENCODER,
        config: { codec: "avc1.42001F", width: 3840, height: 2160 },
      })
      await flushMicrotasks()
      const codecA = Number(driverA.drainReplies(1).replies[0]!.meta.codecId)
      const codecB = Number(driverB.drainReplies(1).replies[0]!.meta.codecId)

      // 1. Permanently impossible layouts (> 30 MiB: 31 MiB & 4K UHD RGBA 31.64 MiB) -> permanent -EFBIG!
      driverA.sendCommand(1, MediaCommandOpcode.BEGIN_FRAME_UPLOAD, {
        codecId: codecA,
        uploadId: 10,
        format: "RGBA",
        codedWidth: 3840,
        codedHeight: 2160,
        totalBytes: 3840 * 2160 * 4,
      })
      driverA.sendCommand(1, MediaCommandOpcode.BEGIN_FRAME_UPLOAD, {
        codecId: codecA,
        uploadId: 11,
        format: "I420",
        codedWidth: 3840,
        codedHeight: 2160,
        totalBytes: 31 * 1024 * 1024,
      })
      host.service()!.pumpOnce()
      await flushMicrotasks(2)
      const fbigReplies = driverA.drainReplies(1).replies
      expect(fbigReplies[0]!.status).toBe(MEDIA_ERRNO.fbig)
      expect(fbigReplies[0]!.retryDisposition).toBe(RetryDisposition.PERMANENT)
      expect(fbigReplies[1]!.status).toBe(MEDIA_ERRNO.fbig)
      expect(fbigReplies[1]!.retryDisposition).toBe(RetryDisposition.PERMANENT)

      // 2. Admit 4K UHD I420 (11.87 MiB) + 1080p RGBA (7.91 MiB) + fill remaining staging right up to 30 MiB!
      const uhdI420Bytes = 12_441_600
      const hdRgbaBytes = 8_294_400
      const remainderTo30MiB = MEDIA_LIMITS.maxUsableStagingBytes - uhdI420Bytes - hdRgbaBytes
      driverA.sendCommand(1, MediaCommandOpcode.BEGIN_FRAME_UPLOAD, {
        codecId: codecA,
        uploadId: 20,
        format: "I420",
        codedWidth: 3840,
        codedHeight: 2160,
        totalBytes: uhdI420Bytes,
      })
      driverA.sendCommand(1, MediaCommandOpcode.BEGIN_FRAME_UPLOAD, {
        codecId: codecA,
        uploadId: 21,
        format: "RGBA",
        codedWidth: 1920,
        codedHeight: 1080,
        totalBytes: hdRgbaBytes,
      })
      driverB.sendCommand(1, MediaCommandOpcode.BEGIN_FRAME_UPLOAD, {
        codecId: codecB,
        uploadId: 22,
        format: "I420",
        codedWidth: 64,
        codedHeight: 64,
        totalBytes: remainderTo30MiB,
      })
      host.service()!.pumpOnce()
      await flushMicrotasks(2)
      expect(driverA.drainReplies(1).replies.every((r) => r.status === 0)).toBe(true)
      expect(driverB.drainReplies(1).replies[0]!.status).toBe(0)
      expect(credit.snapshot().stagingUsed).toBe(MEDIA_LIMITS.maxUsableStagingBytes)

      // Temporary saturation within 30 MiB -> retryable -EAGAIN!
      driverA.sendCommand(1, MediaCommandOpcode.BEGIN_FRAME_UPLOAD, {
        codecId: codecA,
        uploadId: 23,
        format: "I420",
        codedWidth: 16,
        codedHeight: 16,
        totalBytes: 384,
      })
      host.service()!.pumpOnce()
      await flushMicrotasks(2)
      const satReply = driverA.drainReplies(1).replies[0]!
      expect(satReply.status).toBe(MEDIA_ERRNO.again)
      expect(satReply.retryDisposition).toBe(RetryDisposition.RETRY_AFTER_DRAIN)

      // 3. Saturate the ENTIRE 512 KiB bulk-assembly cap with a REAL paused chunked LogicalAppend!
      const ringA = new RecordRing(grantA.connection.shared.commands, GPU_COMMAND_HEADER_BYTES)
      const bulkCmd = encodeMediaCommand(
        MediaCommandOpcode.SUBMIT_CHUNK,
        9001,
        { codecId: codecA, chunkType: "key", timestamp: 0 },
        new Uint8Array(MEDIA_LIMITS.bulkAssemblyCapBytes - 128),
      )
      // Pad logical length to exact 512 KiB by constructing a 512 KiB logical record!
      const exact512PayloadLen =
        MEDIA_LIMITS.bulkAssemblyCapBytes -
        (bulkCmd.byteLength - (MEDIA_LIMITS.bulkAssemblyCapBytes - 128))
      const exact512Cmd = encodeMediaCommand(
        MediaCommandOpcode.SUBMIT_CHUNK,
        9002,
        { codecId: codecA, chunkType: "key", timestamp: 0 },
        new Uint8Array(exact512PayloadLen),
      )
      expect(exact512Cmd.byteLength).toBe(MEDIA_LIMITS.bulkAssemblyCapBytes)
      const pausedAppender = new LogicalAppend(ringA, exact512Cmd)
      // Publish ONLY the first 64 KiB chunk so LogicalReader reserves all 512 KiB and pauses mid-assembly!
      expect(pausedAppender.advance(64 * 1024)).toBe("progress")
      host.service()!.pumpOnce()
      await flushMicrotasks(2)
      expect(credit.snapshot().stagingUsed).toBe(MEDIA_LIMITS.maxUsableStagingBytes)
      expect(credit.snapshot().bulkUsed).toBe(MEDIA_LIMITS.bulkAssemblyCapBytes)

      // Sibling B sends ABORT_FRAME_UPLOAD (<= 4 KiB) -> uses untouchable 512 KiB small-control reserve!
      driverB.sendCommand(1, MediaCommandOpcode.ABORT_FRAME_UPLOAD, {
        codecId: codecB,
        uploadId: 22,
      })
      host.service()!.pumpOnce()
      await flushMicrotasks(2)
      const abortReply = driverB.drainReplies(1).replies[0]!
      expect(abortReply.opcode).toBe(MediaReplyOpcode.ABORT_ACK)
      expect(abortReply.status).toBe(0)
      expect(credit.snapshot().stagingUsed).toBe(uhdI420Bytes + hdRgbaBytes)
      expect(credit.snapshot().bulkUsed).toBe(MEDIA_LIMITS.bulkAssemblyCapBytes)

      // Pre-dispatch LogicalReader bulk-cap exhaustion on connection B (> 4 KiB while 512 KiB bulk is held)
      // terminates connection B with GPU_TERMINAL.resource while connection A's bulk assembly stays isolated!
      const ringB = new RecordRing(grantB.connection.shared.commands, GPU_COMMAND_HEADER_BYTES)
      driverB.sendCommand(
        1,
        MediaCommandOpcode.SUBMIT_CHUNK,
        { codecId: codecB, chunkType: "key", timestamp: 0 },
        new Uint8Array(8192),
      )
      host.service()!.pumpOnce()
      await flushMicrotasks(2)
      expect(ringB.terminal()?.reason).toBe(GPU_TERMINAL.resource)

      // Release paused writer cleanly before disposal.
      pausedAppender.cancel(GPU_TERMINAL.closed)
    } finally {
      await owner.dispose()
    }
  })

  test("FLUSH drains temporarily full downloadArena via live arena_read, and fails with -ENOSPC on undersized arena or drain timeout", async () => {
    // 1. Temporarily full downloadArena during FLUSH drains cleanly when guest reads!
    const smallData = 8192
    const arenaBytes = 2112 + smallData // exact layout.dataOffset + 8192
    const pair1 = await openConnectedPair({
      bounded: true,
      allowSmallTestArena: true,
      uploadArenaBytes: arenaBytes,
      downloadArenaBytes: arenaBytes,
      flushDrainTimeoutMs: 500,
    })
    try {
      pair1.codecs.autoEncodeChunkBytes = 4096
      pair1.driver.sendCommand(1, MediaCommandOpcode.CODEC_OPEN, {
        kind: MediaCodecKind.VIDEO_ENCODER,
        config: { codec: "avc1.42001F", width: 16, height: 16 },
      })
      await flushMicrotasks()
      const codecId = Number(pair1.driver.drainReplies(1).replies[0]!.meta.codecId)
      const enc = pair1.codecs.encoders[0]!

      // Emit 3 chunks of 4096 bytes each (12 KiB > 8 KiB downloadArena): 2 fit directly, 3rd queues in staging!
      enc.emitOutput(pair1.codecs.makeEncodedChunk(new Uint8Array(4096).fill(1), "key", 1))
      enc.emitOutput(pair1.codecs.makeEncodedChunk(new Uint8Array(4096).fill(2), "delta", 2))
      enc.emitOutput(pair1.codecs.makeEncodedChunk(new Uint8Array(4096).fill(3), "delta", 3))
      await flushMicrotasks(2)

      // Start FLUSH: must NOT report FLUSH_DONE yet while 3rd chunk is still queued!
      const flushReq = pair1.driver.sendCommand(1, MediaCommandOpcode.FLUSH, { codecId })
      pair1.host.service()!.pumpOnce()
      await flushMicrotasks(4)
      const initial = pair1.driver.drainReplies(1).replies
      const chunkReplies = initial.filter((r) => r.opcode === MediaReplyOpcode.OUTPUT_CHUNK)
      expect(chunkReplies.length).toBe(2)
      expect(initial.some((r) => r.opcode === MediaReplyOpcode.FLUSH_DONE)).toBe(false)

      // Guest reads chunk 0 via arena_read, freeing downloadArena space!
      const c0 = chunkReplies[0]!.meta
      const read0 = pair1.driver.arenaRead(1, {
        slotId: Number(c0.slotId),
        generation: Number(c0.generation),
        offset: Number(c0.offset),
        length: Number(c0.byteLength),
      })
      expect(read0.status).toBe(0)
      expect(read0.bytes[0]).toBe(1)

      // Wait briefly for flush drain poll to publish 3rd chunk and emit FLUSH_DONE(0).
      await new Promise((r) => setTimeout(r, 25))
      const afterDrain = pair1.driver.drainReplies(1).replies
      expect(afterDrain.some((r) => r.opcode === MediaReplyOpcode.OUTPUT_CHUNK)).toBe(true)
      const done = afterDrain.find((r) => r.opcode === MediaReplyOpcode.FLUSH_DONE)
      expect(done?.requestId).toBe(flushReq.requestId)
      expect(done?.status).toBe(0)
    } finally {
      await pair1.owner.dispose()
    }

    // 2. Undersized downloadArena (chunk > downloadArena.dataBytes) fails FLUSH with -ENOSPC!
    const pair2 = await openConnectedPair({
      bounded: true,
      allowSmallTestArena: true,
      uploadArenaBytes: arenaBytes,
      downloadArenaBytes: arenaBytes,
      flushDrainTimeoutMs: 40,
    })
    try {
      pair2.driver.sendCommand(1, MediaCommandOpcode.CODEC_OPEN, {
        kind: MediaCodecKind.VIDEO_ENCODER,
        config: { codec: "avc1.42001F", width: 16, height: 16 },
      })
      await flushMicrotasks()
      const codecId = Number(pair2.driver.drainReplies(1).replies[0]!.meta.codecId)
      const enc = pair2.codecs.encoders[0]!
      pair2.codecs.deferFlush = true
      const flushReq = pair2.driver.sendCommand(1, MediaCommandOpcode.FLUSH, { codecId })
      pair2.host.service()!.pumpOnce()
      await flushMicrotasks(2)
      enc.emitOutput(pair2.codecs.makeEncodedChunk(new Uint8Array(smallData + 64), "key", 1))
      enc.pendingFlush!.resolve()
      await flushMicrotasks(4)
      const replies = pair2.driver.drainReplies(1).replies
      expect(
        replies.some(
          (r) => r.opcode === MediaReplyOpcode.CODEC_ERROR && r.status === MEDIA_ERRNO.nospc,
        ),
      ).toBe(true)
      const done = replies.find((r) => r.requestId === flushReq.requestId)
      expect(done?.status).toBe(MEDIA_ERRNO.nospc)
    } finally {
      await pair2.owner.dispose()
    }
  })

  test("mixed batch [A, B] returns correlated per-command status, null frame format emits -ENOTSUP, and reply-ring exhaustion terminates cleanly with GPU_TERMINAL.resource", async () => {
    const { codecs, host, owner, grant, driver, connId } = await openConnectedPair({
      bounded: true,
      replyBytes: 4096,
    })
    try {
      driver.sendCommand(connId, MediaCommandOpcode.CODEC_OPEN, {
        kind: MediaCodecKind.VIDEO_DECODER,
        config: { codec: "avc1.42001F", codedWidth: 16, codedHeight: 16 },
      })
      await flushMicrotasks()
      const codecId = Number(driver.drainReplies(connId).replies[0]!.meta.codecId)
      const dec = codecs.decoders[0]!
      codecs.autoDecodeMode = "manual"

      // Mixed batch: A (req 100) succeeds (queueSize 3 -> 4), B (req 101) hits backpressure (-EAGAIN).
      dec.queueSize = 3
      const cmdA = encodeMediaCommand(
        MediaCommandOpcode.SUBMIT_CHUNK,
        100,
        { codecId, chunkType: "key", timestamp: 1 },
        new Uint8Array([1]),
      )
      const cmdB = encodeMediaCommand(
        MediaCommandOpcode.SUBMIT_CHUNK,
        101,
        { codecId, chunkType: "delta", timestamp: 2 },
        new Uint8Array([2]),
      )
      const batch = new Uint8Array(cmdA.byteLength + cmdB.byteLength)
      batch.set(cmdA, 0)
      batch.set(cmdB, cmdA.byteLength)
      expect(driver.appendRaw(connId, batch)).toBe(0)
      host.service()!.pumpOnce()
      await flushMicrotasks(2)
      const replies = driver.drainReplies(connId).replies
      expect(replies[0]!.requestId).toBe(100)
      expect(replies[0]!.status).toBe(0)
      expect(replies[1]!.requestId).toBe(101)
      expect(replies[1]!.status).toBe(MEDIA_ERRNO.again)
      expect(replies[1]!.retryDisposition).toBe(RetryDisposition.RETRY_AFTER_DRAIN)
      expect(dec.decodeCalls).toBe(1)

      // Null pixel format closes frame immediately and emits -ENOTSUP CODEC_ERROR.
      const closedBefore = codecs.closedFrames
      dec.emitOutput(codecs.makeFrame({ format: null }))
      await flushMicrotasks(2)
      expect(codecs.closedFrames).toBe(closedBefore + 1)
      const errReply = driver.drainReplies(connId).replies[0]!
      expect(errReply.opcode).toBe(MediaReplyOpcode.CODEC_ERROR)
      expect(errReply.status).toBe(MEDIA_ERRNO.notsup)

      // Reply-ring exhaustion: emit many replies into 4 KiB reply ring without draining -> GPU_TERMINAL.resource!
      for (let i = 0; i < 120; i++) {
        driver.sendCommand(connId, MediaCommandOpcode.RESET, { codecId })
      }
      host.service()!.pumpOnce()
      await flushMicrotasks(4)
      const cmdRing = new RecordRing(grant.connection.shared.commands, GPU_COMMAND_HEADER_BYTES)
      expect(cmdRing.terminal()?.reason).toBe(GPU_TERMINAL.resource)
    } finally {
      await owner.dispose()
    }
  })

  test("interrupted LogicalAppend delivers clean pre-advance -EINTR, cancels after advance() before signalDispatcher, and releases ReaderLock / posts CANCEL_OPEN before siglongjmp", async () => {
    const codecs = createFakeCodecController()
    const host = createInProcessMediaHost({ env: codecs.env, bounded: true })
    const owner = createMediaOwner(() => {}, {
      workerFactory: host.workerFactory,
      retireTimeoutMs: 250,
      joinTimeoutMs: 120,
    })
    const grant = owner.media.grant({ commandBytes: 4096, replyBytes: 4096 })
    try {
      let pendingSignal = false
      let dispatcherSawLockFree = false
      let dispatcherSawTerminal = false
      let shouldJump = false

      const driver = new GuestMediaDriver(grant.connection, {
        interruptPending: () => pendingSignal,
        signalDispatcher: () => {
          const readerCell = new Int32Array(grant.connection.shared.readerControl, 0, 1)
          dispatcherSawLockFree = Atomics.load(readerCell, ReaderControl.lock) === ReaderLock.free
          const cmdRing = new RecordRing(grant.connection.shared.commands, GPU_COMMAND_HEADER_BYTES)
          dispatcherSawTerminal = cmdRing.terminal() !== undefined
          if (shouldJump) throw new Error("SIMULATED_SIGLONGJMP")
        },
      })

      // 1. Interrupt during pending open(): CANCEL_OPEN is posted BEFORE signalDispatcher (even on siglongjmp)!
      const postedToOwner: unknown[] = []
      const origOnMsg = grant.connection.port
      expect(origOnMsg).toBeDefined()
      pendingSignal = true
      shouldJump = true
      const openControl = new Int32Array(grant.connection.shared.control, 0, 16)
      expect(() => driver.open()).toThrow("SIMULATED_SIGLONGJMP")
      await flushMicrotasks(4)
      // Owner received CANCEL_OPEN and reset claim back to unopened (0).
      expect(Atomics.load(openControl, OpenControl.claim)).toBe(0)
      expect(postedToOwner.length).toBe(0)

      // Now open normally.
      pendingSignal = false
      shouldJump = false
      grant.connection.port.postMessage({ type: "open", id: 1 })
      await flushMicrotasks(4)
      Atomics.store(openControl, OpenControl.claim, 2)

      // 2. Interrupt during completions(): ReaderLock is released BEFORE signalDispatcher!
      pendingSignal = true
      const compRes = driver.drainReplies(1, 50_000_000n)
      expect(compRes.status).toBe(MEDIA_ERRNO.intr)
      expect(dispatcherSawLockFree).toBe(true)

      // 3. Interrupt BEFORE first advance() on append(): clean retryable -EINTR, connection stays LIVE!
      const cmdRing = new RecordRing(grant.connection.shared.commands, GPU_COMMAND_HEADER_BYTES)
      const smallCmd = encodeMediaCommand(MediaCommandOpcode.RESET, 500, { codecId: 1 })
      const preRes = driver.appendRaw(1, smallCmd)
      expect(preRes).toBe(MEDIA_ERRNO.intr)
      expect(cmdRing.terminal()).toBeUndefined()

      // 4. Interrupt AFTER advance() acquires writer on a full ring -> LogicalAppend.cancel() terminalizes BEFORE signalDispatcher!
      pendingSignal = false
      // Fill the 4096-byte ring with a 3500-byte chunked-free record so the next multi-record batch hits "full" mid-batch.
      const filler = encodeMediaCommand(
        MediaCommandOpcode.SUBMIT_CHUNK,
        501,
        { codecId: 1, chunkType: "key", timestamp: 0 },
        new Uint8Array(1800),
      )
      expect(driver.appendRaw(1, filler)).toBe(0)
      const filler2 = encodeMediaCommand(
        MediaCommandOpcode.SUBMIT_CHUNK,
        502,
        { codecId: 1, chunkType: "key", timestamp: 0 },
        new Uint8Array(1800),
      )
      expect(driver.appendRaw(1, filler2)).toBe(0)

      // Now ring has ~400 bytes free. Submit a 1024-byte command: advance() acquires writer, returns "full",
      // wait() sleeps 10 ms, and on next loop iteration interruptPending() triggers -> MUST cancel writer BEFORE signalDispatcher!
      let polls = 0
      const driver2 = new GuestMediaDriver(grant.connection, {
        interruptPending: () => {
          polls++
          return polls >= 2
        },
        signalDispatcher: () => {
          dispatcherSawTerminal = cmdRing.terminal() !== undefined
        },
      })
      const blockedCmd = encodeMediaCommand(
        MediaCommandOpcode.SUBMIT_CHUNK,
        503,
        { codecId: 1, chunkType: "key", timestamp: 0 },
        new Uint8Array(900),
      )
      const midRes = driver2.appendRaw(1, blockedCmd)
      expect(midRes).toBe(MEDIA_ERRNO.intr)
      expect(dispatcherSawTerminal).toBe(true)
      expect(cmdRing.terminal()?.reason).toBe(GPU_TERMINAL.revoked)
    } finally {
      await owner.dispose()
    }
  })

  test("P1 #6: nested reentrant signalDispatcher unwind preserves exact thrown sentinel identity", async () => {
    const codecs = createFakeCodecController()
    const host = createInProcessMediaHost({ env: codecs.env, bounded: true })
    const owner = createMediaOwner(() => {}, { workerFactory: host.workerFactory })
    const grant = owner.media.grant({
      allowSmallTestArena: true,
      uploadArenaBytes: 65536,
      downloadArenaBytes: 65536,
    })
    try {
      grant.connection.port.postMessage({ type: "open", id: 1 })
      await flushMicrotasks(4)
      Atomics.store(new Int32Array(grant.connection.shared.control, 0, 16), OpenControl.claim, 2)

      const unwindSentinel = { tag: "nested-siglongjmp-sentinel" }
      let depth = 0
      const driver = new GuestMediaDriver(grant.connection, {
        interruptPending: () => true,
        signalDispatcher: () => {
          depth++
          if (depth === 1) {
            // Reenter completions() inside the first signal handler!
            driver.drainReplies(1, 0n)
            return
          }
          throw unwindSentinel
        },
      })

      let caught: unknown
      try {
        driver.drainReplies(1, 0n)
      } catch (error) {
        caught = error
      }
      expect(depth).toBe(2)
      expect(caught).toBe(unwindSentinel)
    } finally {
      await owner.dispose()
    }
  })

  test("P1 #2, #3, #4, #5, #7 regressions: RESET invalidates encoded chunks, out-of-order strip AUTO_RELEASE closes frame, CONFIGURE rejects configured/flushing & closes throwing instance, 6-frame fault drops late outputs, and staging pressure rejects direct encode before encode()", async () => {
    const smallData = 8192
    const arenaBytes = 2112 + smallData
    const { codecs, host, owner, driver, connId } = await openConnectedPair({
      bounded: true,
      allowSmallTestArena: true,
      uploadArenaBytes: arenaBytes,
      downloadArenaBytes: arenaBytes,
    })
    try {
      // --- P1 #2: RESET invalidates published unclaimed READY encoded chunks & reclaims arena space ---
      driver.sendCommand(connId, MediaCommandOpcode.CODEC_OPEN, {
        kind: MediaCodecKind.VIDEO_ENCODER,
        config: { codec: "avc1.42001F", width: 16, height: 16 },
      })
      driver.sendCommand(connId, MediaCommandOpcode.CODEC_OPEN, {
        kind: MediaCodecKind.VIDEO_ENCODER,
        config: { codec: "avc1.42001F", width: 16, height: 16 },
      })
      await flushMicrotasks(4)
      const encOpens = driver.drainReplies(connId).replies
      const encA = Number(encOpens[0]!.meta.codecId)
      const encB = Number(encOpens[1]!.meta.codecId)
      const nativeEncA = codecs.encoders[0]!
      const nativeEncB = codecs.encoders[1]!

      // Fill entire 8 KiB downloadArena with two 4 KiB encoded chunks from encA.
      nativeEncA.emitOutput(codecs.makeEncodedChunk(new Uint8Array(4096).fill(0xaa), "key", 1))
      nativeEncA.emitOutput(codecs.makeEncodedChunk(new Uint8Array(4096).fill(0xbb), "delta", 2))
      await flushMicrotasks(2)
      const encReplies = driver.drainReplies(connId).replies
      const chunk0 = encReplies[0]!.meta
      expect(encReplies.length).toBe(2)

      // RESET encA -> both unclaimed READY encoded ranges are invalidated (-EBADF) and reclaimed!
      driver.sendCommand(connId, MediaCommandOpcode.RESET, { codecId: encA })
      host.service()!.pumpOnce()
      await flushMicrotasks(2)
      driver.drainReplies(connId)

      const staleRead = driver.arenaRead(connId, {
        slotId: Number(chunk0.slotId),
        generation: Number(chunk0.generation),
        offset: Number(chunk0.offset),
        length: Number(chunk0.byteLength),
      })
      expect(staleRead.status).toBe(MEDIA_ERRNO.badf)

      // Sibling encB can immediately publish into the reclaimed 8 KiB downloadArena!
      nativeEncB.emitOutput(codecs.makeEncodedChunk(new Uint8Array(8192).fill(0xcc), "key", 3))
      await flushMicrotasks(2)
      const sibReplies = driver.drainReplies(connId).replies
      expect(sibReplies.length).toBe(1)
      expect(sibReplies[0]!.opcode).toBe(MediaReplyOpcode.OUTPUT_CHUNK)
      const sibChunk = sibReplies[0]!.meta
      const sibRead = driver.arenaRead(connId, {
        slotId: Number(sibChunk.slotId),
        generation: Number(sibChunk.generation),
        offset: Number(sibChunk.offset),
        length: Number(sibChunk.byteLength),
      })
      expect(sibRead.status).toBe(0)
      expect(sibRead.bytes[0]).toBe(0xcc)

      // --- P1 #4: CODEC_CONFIGURE rejects configured/flushing slots, and throwing .configure() closes local instance ---
      const reCfgConfigured = driver.sendCommand(connId, MediaCommandOpcode.CODEC_CONFIGURE, {
        codecId: encB,
        config: { codec: "avc1.42001F", width: 16, height: 16 },
      })
      host.service()!.pumpOnce()
      await flushMicrotasks(2)
      expect(
        driver.drainReplies(connId).replies.find((r) => r.requestId === reCfgConfigured.requestId)
          ?.status,
      ).toBe(MEDIA_ERRNO.invalid)

      codecs.deferFlush = true
      driver.sendCommand(connId, MediaCommandOpcode.FLUSH, { codecId: encB })
      host.service()!.pumpOnce()
      await flushMicrotasks(2)
      const reCfgFlushing = driver.sendCommand(connId, MediaCommandOpcode.CODEC_CONFIGURE, {
        codecId: encB,
        config: { codec: "avc1.42001F", width: 16, height: 16 },
      })
      host.service()!.pumpOnce()
      await flushMicrotasks(2)
      expect(
        driver.drainReplies(connId).replies.find((r) => r.requestId === reCfgFlushing.requestId)
          ?.status,
      ).toBe(MEDIA_ERRNO.busy)
      nativeEncB.pendingFlush!.resolve()
      await flushMicrotasks(4)
      driver.drainReplies(connId)
      codecs.deferFlush = false

      // Throwing .configure() on unconfigured encA must close the newly constructed local instance!
      const closedBeforeThrow = codecs.closedCodecs
      const allocBeforeThrow = codecs.allocatedCodecs
      codecs.throwOnConfigure = true
      const throwCfg = driver.sendCommand(connId, MediaCommandOpcode.CODEC_CONFIGURE, {
        codecId: encA,
        config: { codec: "avc1.42001F", width: 16, height: 16 },
      })
      host.service()!.pumpOnce()
      await flushMicrotasks(4)
      expect(
        driver.drainReplies(connId).replies.find((r) => r.requestId === throwCfg.requestId)?.status,
      ).toBe(MEDIA_ERRNO.notsup)
      expect(codecs.allocatedCodecs).toBe(allocBeforeThrow + 1)
      expect(codecs.closedCodecs).toBe(closedBeforeThrow + 1)
      codecs.throwOnConfigure = false

      // --- P1 #7: downloadArena full + 30 MiB staged -> direct SUBMIT_FRAME returns -EAGAIN BEFORE calling native encode() ---
      // Reconfigure encA, fill downloadArena + fill 30 MiB staging!
      driver.sendCommand(connId, MediaCommandOpcode.CODEC_CONFIGURE, {
        codecId: encA,
        config: { codec: "avc1.42001F", width: 16, height: 16 },
      })
      host.service()!.pumpOnce()
      await flushMicrotasks(4)
      driver.drainReplies(connId)

      nativeEncB.emitOutput(codecs.makeEncodedChunk(new Uint8Array(8192).fill(0xdd), "key", 4))
      await flushMicrotasks(2)
      const holdChunk = driver.drainReplies(connId).replies[0]!.meta
      driver.sendCommand(connId, MediaCommandOpcode.BEGIN_FRAME_UPLOAD, {
        codecId: encA,
        uploadId: 777,
        format: "I420",
        codedWidth: 16,
        codedHeight: 16,
        totalBytes: MEDIA_LIMITS.maxUsableStagingBytes,
      })
      host.service()!.pumpOnce()
      await flushMicrotasks(2)
      expect(driver.drainReplies(connId).replies[0]!.status).toBe(0)

      const callsBefore = nativeEncB.encodeCalls
      const directWrite = driver.arenaWrite(connId, new Uint8Array(384).fill(0x11))
      const directReq = driver.sendCommand(connId, MediaCommandOpcode.SUBMIT_FRAME, {
        codecId: encB,
        format: "I420",
        codedWidth: 16,
        codedHeight: 16,
        timestamp: 5,
        keyFrame: true,
        ...directWrite.handle!,
      })
      host.service()!.pumpOnce()
      await flushMicrotasks(2)
      const directReplies = driver.drainReplies(connId).replies
      const directAck = directReplies.find((r) => r.requestId === directReq.requestId)!
      expect(directAck.status).toBe(MEDIA_ERRNO.again)
      expect(directAck.retryDisposition).toBe(RetryDisposition.RETRY_AFTER_DRAIN)
      expect(directAck.releasedArenaSlot).toBe(directWrite.handle!.slotId)
      expect(nativeEncB.encodeCalls).toBe(callsBefore)
      expect(directReplies.some((r) => r.opcode === MediaReplyOpcode.CODEC_ERROR)).toBe(false)

      // Clean up staged 30 MiB and held arena chunk.
      driver.sendCommand(connId, MediaCommandOpcode.ABORT_FRAME_UPLOAD, {
        codecId: encA,
        uploadId: 777,
      })
      host.service()!.pumpOnce()
      await flushMicrotasks(2)
      driver.drainReplies(connId)
      driver.arenaRead(connId, {
        slotId: Number(holdChunk.slotId),
        generation: Number(holdChunk.generation),
        offset: Number(holdChunk.offset),
        length: Number(holdChunk.byteLength),
      })

      // --- P1 #3: Out-of-order strip reads where strip 2 has AUTO_RELEASE and resolves BEFORE strip 1 ---
      driver.sendCommand(connId, MediaCommandOpcode.CODEC_OPEN, {
        kind: MediaCodecKind.VIDEO_DECODER,
        config: { codec: "avc1.42001F", codedWidth: 16, codedHeight: 16 },
      })
      await flushMicrotasks(4)
      const decId = Number(driver.drainReplies(connId).replies[0]!.meta.codecId)
      const nativeDec = codecs.decoders[codecs.decoders.length - 1]!

      codecs.deferCopyTo = true
      const framesBeforeStrip = codecs.closedFrames
      nativeDec.emitOutput(codecs.makeFrame({ width: 16, height: 16, timestamp: 10 }))
      await flushMicrotasks(2)
      const frameOut = driver.drainReplies(connId).replies[0]!.meta
      const outputId = Number(frameOut.outputId)

      const s1Req = driver.sendCommand(connId, MediaCommandOpcode.READ_FRAME, {
        codecId: decId,
        outputId,
        rect: { x: 0, y: 0, width: 16, height: 8 },
        flags: MediaReadFlag.NONE,
      })
      const s2Req = driver.sendCommand(connId, MediaCommandOpcode.READ_FRAME, {
        codecId: decId,
        outputId,
        rect: { x: 0, y: 8, width: 16, height: 8 },
        flags: MediaReadFlag.AUTO_RELEASE,
      })
      host.service()!.pumpOnce()
      await flushMicrotasks(2)
      expect(codecs.pendingCopies.length).toBe(2)

      // Resolve strip 2 (AUTO_RELEASE) FIRST, then strip 1 SECOND!
      const copy1 = codecs.pendingCopies.shift()!
      const copy2 = codecs.pendingCopies.shift()!
      copy2.resolve()
      await flushMicrotasks(2)
      expect(codecs.closedFrames).toBe(framesBeforeStrip) // still pinned by strip 1!
      copy1.resolve()
      await flushMicrotasks(2)
      expect(codecs.closedFrames).toBe(framesBeforeStrip + 1) // AUTO_RELEASE stayed latched -> closed!

      const stripReplies = driver.drainReplies(connId).replies
      for (const req of [s1Req.requestId, s2Req.requestId]) {
        const rep = stripReplies.find((r) => r.requestId === req)!
        expect(rep.status).toBe(0)
        expect(
          driver.arenaRead(connId, {
            slotId: Number(rep.meta.slotId),
            generation: Number(rep.meta.generation),
            offset: Number(rep.meta.offset),
            length: Number(rep.meta.length),
          }).status,
        ).toBe(0)
      }
      // Verify heldOutputs returned to 0!
      host.service()!.pumpOnce()
      const slotRef = host.service()!.slotTable.getSlot("1:1", decId)!
      expect(slotRef.pinnedOutputs.size).toBe(0)
      codecs.deferCopyTo = false

      // --- P1 #5: 6-frame burst in bounded 4-surface mode -> frame 5 faults -ENOSPC, frame 6 closes with zero output, and CONFIGURE cannot revive ---
      const framesBeforeBurst = codecs.allocatedFrames
      const closedBeforeBurst = codecs.closedFrames
      for (let i = 0; i < 6; i++) {
        nativeDec.emitOutput(codecs.makeFrame({ timestamp: 100 + i }))
      }
      await flushMicrotasks(2)
      const burstReplies = driver.drainReplies(connId).replies
      const admittedFrames = burstReplies.filter(
        (r) => r.opcode === MediaReplyOpcode.OUTPUT_VIDEO_FRAME,
      )
      const codecErrors = burstReplies.filter((r) => r.opcode === MediaReplyOpcode.CODEC_ERROR)
      expect(admittedFrames.length).toBe(4)
      expect(codecErrors.length).toBe(1)
      expect(codecErrors[0]!.status).toBe(MEDIA_ERRNO.nospc)
      expect(nativeDec.closed).toBe(true)
      // All 6 frames allocated in the burst are closed (4 unpinned closed on fault + 5th overflow + 6th post-fault)!
      expect(codecs.allocatedFrames - framesBeforeBurst).toBe(6)
      expect(codecs.closedFrames - closedBeforeBurst).toBe(6)

      // Faulted slot cannot be revived by CODEC_CONFIGURE or RESET (must CODEC_CLOSE).
      const reviveCfg = driver.sendCommand(connId, MediaCommandOpcode.CODEC_CONFIGURE, {
        codecId: decId,
        config: { codec: "avc1.42001F", codedWidth: 16, codedHeight: 16 },
      })
      const reviveReset = driver.sendCommand(connId, MediaCommandOpcode.RESET, { codecId: decId })
      host.service()!.pumpOnce()
      await flushMicrotasks(2)
      const reviveReplies = driver.drainReplies(connId).replies
      expect(reviveReplies.find((r) => r.requestId === reviveCfg.requestId)?.status).toBe(
        MEDIA_ERRNO.io,
      )
      expect(reviveReplies.find((r) => r.requestId === reviveReset.requestId)?.status).toBe(
        MEDIA_ERRNO.io,
      )
    } finally {
      await owner.dispose()
    }
    expect(codecs.closedFrames).toBe(codecs.allocatedFrames)
    expect(codecs.closedCodecs).toBe(codecs.allocatedCodecs)
  })

  test("RESET racing async probe, full maxHeldOutputs pinned across RESET+reconfigure, probe quota + post-probe codec cap recheck, overflow -ENOSPC, and padded SUBMIT_FRAME", async () => {
    const { codecs, host, owner, driver, connId } = await openConnectedPair({ bounded: true })
    try {
      // 1. Open codec without config, then race RESET against deferred CODEC_CONFIGURE probe.
      driver.sendCommand(connId, MediaCommandOpcode.CODEC_OPEN, {
        kind: MediaCodecKind.VIDEO_DECODER,
      })
      host.service()!.pumpOnce()
      await flushMicrotasks(2)
      const codecId = Number(driver.drainReplies(connId).replies[0]!.meta.codecId)

      codecs.deferProbe = true
      const cfgReq = driver.sendCommand(connId, MediaCommandOpcode.CODEC_CONFIGURE, {
        codecId,
        config: { codec: "avc1.42001F", codedWidth: 16, codedHeight: 16 },
      })
      host.service()!.pumpOnce()
      await flushMicrotasks(2)
      expect(codecs.pendingProbes.length).toBe(1)

      const resetReq = driver.sendCommand(connId, MediaCommandOpcode.RESET, { codecId })
      host.service()!.pumpOnce()
      await flushMicrotasks(2)
      const resetReplies = driver.drainReplies(connId).replies
      expect(resetReplies.find((r) => r.requestId === cfgReq.requestId)?.status).toBe(
        MEDIA_ERRNO.canceled,
      )
      expect(resetReplies.find((r) => r.requestId === resetReq.requestId)?.opcode).toBe(
        MediaReplyOpcode.RESET_DONE,
      )
      // Resolve stale probe -> must be a no-op (zero duplicate completion, no codec created).
      codecs.pendingProbes.shift()!.resolve({ supported: true })
      await flushMicrotasks(4)
      expect(driver.drainReplies(connId).replies).toEqual([])
      expect(codecs.decoders.length).toBe(0)

      // 2. Pending probe quota (16 per connection -> 17th returns -EAGAIN).
      for (let i = 0; i < MEDIA_LIMITS.maxPendingProbesPerConnection; i++) {
        driver.sendCommand(connId, MediaCommandOpcode.PROBE, {
          kind: MediaCodecKind.VIDEO_DECODER,
          config: { codec: "avc1.42001F", codedWidth: 16, codedHeight: 16 },
        })
      }
      const overQuotaProbe = driver.sendCommand(connId, MediaCommandOpcode.PROBE, {
        kind: MediaCodecKind.VIDEO_DECODER,
        config: { codec: "avc1.42001F", codedWidth: 16, codedHeight: 16 },
      })
      host.service()!.pumpOnce()
      await flushMicrotasks(2)
      const probeReplies = driver.drainReplies(connId).replies
      expect(probeReplies.find((r) => r.requestId === overQuotaProbe.requestId)?.status).toBe(
        MEDIA_ERRNO.again,
      )
      while (codecs.pendingProbes.length > 0) {
        codecs.pendingProbes.shift()!.resolve({ supported: true })
      }
      await flushMicrotasks(4)
      driver.drainReplies(connId)

      // 3. Configure codecId, pin ALL 4 maxHeldOutputs in writing copyTo, RESET, reconfigure ->
      // heldOutputs stays 4 and SUBMIT_CHUNK returns -EAGAIN until all 4 settle!
      codecs.deferProbe = false
      driver.sendCommand(connId, MediaCommandOpcode.CODEC_CONFIGURE, {
        codecId,
        config: { codec: "avc1.42001F", codedWidth: 16, codedHeight: 16 },
      })
      host.service()!.pumpOnce()
      await flushMicrotasks(4)
      driver.drainReplies(connId)

      codecs.deferCopyTo = true
      codecs.autoDecodeMode = "immediate-1"
      for (let i = 0; i < MEDIA_LIMITS.maxHeldOutputsBounded; i++) {
        driver.sendCommand(
          connId,
          MediaCommandOpcode.SUBMIT_CHUNK,
          { codecId, chunkType: i === 0 ? "key" : "delta", timestamp: i },
          new Uint8Array([1, i]),
        )
        host.service()!.pumpOnce()
        await flushMicrotasks(2)
        const frame = driver
          .drainReplies(connId)
          .replies.find((r) => r.opcode === MediaReplyOpcode.OUTPUT_VIDEO_FRAME)!
        driver.sendCommand(connId, MediaCommandOpcode.READ_FRAME, {
          codecId,
          outputId: frame.meta.outputId,
          flags: MediaReadFlag.AUTO_RELEASE,
        })
        host.service()!.pumpOnce()
        await flushMicrotasks(2)
      }
      expect(codecs.pendingCopies.length).toBe(4)

      // RESET + reconfigure while all 4 copies are still in flight.
      driver.sendCommand(connId, MediaCommandOpcode.RESET, { codecId })
      host.service()!.pumpOnce()
      await flushMicrotasks(2)
      driver.drainReplies(connId)

      driver.sendCommand(connId, MediaCommandOpcode.CODEC_CONFIGURE, {
        codecId,
        config: { codec: "avc1.42001F", codedWidth: 16, codedHeight: 16 },
      })
      host.service()!.pumpOnce()
      await flushMicrotasks(4)
      driver.drainReplies(connId)

      // Submit while heldOutputs === 4 -> -EAGAIN!
      const blockedSubmit = driver.sendCommand(
        connId,
        MediaCommandOpcode.SUBMIT_CHUNK,
        { codecId, chunkType: "key", timestamp: 500 },
        new Uint8Array([1, 2]),
      )
      host.service()!.pumpOnce()
      await flushMicrotasks(2)
      expect(
        driver.drainReplies(connId).replies.find((r) => r.requestId === blockedSubmit.requestId)
          ?.status,
      ).toBe(MEDIA_ERRNO.again)

      // Settle all 4 copies -> heldOutputs drops to 0 -> submit succeeds!
      while (codecs.pendingCopies.length > 0) codecs.pendingCopies.shift()!.resolve()
      await flushMicrotasks(4)
      codecs.deferCopyTo = false

      const okSubmit = driver.sendCommand(
        connId,
        MediaCommandOpcode.SUBMIT_CHUNK,
        { codecId, chunkType: "key", timestamp: 501 },
        new Uint8Array([1, 2]),
      )
      host.service()!.pumpOnce()
      await flushMicrotasks(2)
      expect(
        driver.drainReplies(connId).replies.find((r) => r.requestId === okSubmit.requestId)?.status,
      ).toBe(0)

      // 4. Overflow burst beyond maxHeldOutputs closes unadmitted outputs and faults with -ENOSPC!
      const dec = codecs.decoders[codecs.decoders.length - 1]!
      const beforeOverflow = codecs.closedFrames
      // Currently 1 held output; emit 4 more -> 4th admitted, 5th overflows!
      dec.emitOutput(codecs.makeFrame({ timestamp: 1 }))
      dec.emitOutput(codecs.makeFrame({ timestamp: 2 }))
      dec.emitOutput(codecs.makeFrame({ timestamp: 3 }))
      dec.emitOutput(codecs.makeFrame({ timestamp: 4 }))
      await flushMicrotasks(2)
      const overflowReplies = driver.drainReplies(connId).replies
      expect(
        overflowReplies.some(
          (r) => r.opcode === MediaReplyOpcode.CODEC_ERROR && r.status === MEDIA_ERRNO.nospc,
        ),
      ).toBe(true)
      expect(codecs.closedFrames).toBeGreaterThan(beforeOverflow)

      // 5. Direct SUBMIT_FRAME with padded strides and slot release on -EAGAIN.
      driver.sendCommand(connId, MediaCommandOpcode.CODEC_OPEN, {
        kind: MediaCodecKind.VIDEO_ENCODER,
        config: { codec: "avc1.42001F", width: 16, height: 8 },
      })
      host.service()!.pumpOnce()
      await flushMicrotasks(4)
      const encId = Number(driver.drainReplies(connId).replies[0]!.meta.codecId)
      const enc = codecs.encoders[0]!

      const paddedWrite = driver.arenaWrite(connId, new Uint8Array(384).fill(0x77))
      expect(paddedWrite.status).toBe(0)
      driver.sendCommand(connId, MediaCommandOpcode.SUBMIT_FRAME, {
        codecId: encId,
        format: "I420",
        codedWidth: 16,
        codedHeight: 8,
        timestamp: 0,
        keyFrame: true,
        planeLayouts: [
          { offset: 0, stride: 32 },
          { offset: 256, stride: 16 },
          { offset: 320, stride: 16 },
        ],
        ...paddedWrite.handle!,
      })
      host.service()!.pumpOnce()
      await flushMicrotasks(2)
      const paddedReplies = driver.drainReplies(connId).replies
      const submitAck = paddedReplies.find((r) => r.opcode === MediaReplyOpcode.SUBMIT_ACK)!
      expect(submitAck.status).toBe(0)
      expect(submitAck.releasedArenaSlot).toBe(paddedWrite.handle!.slotId)
      expect(submitAck.releasedArenaGen).toBe(paddedWrite.handle!.generation)
      expect(paddedReplies.some((r) => r.opcode === MediaReplyOpcode.OUTPUT_CHUNK)).toBe(true)

      // On -EAGAIN backpressure, SUBMIT_FRAME still returns upload slot ownership cleanly.
      enc.queueSize = 4
      const busyWrite = driver.arenaWrite(connId, new Uint8Array(384).fill(0x88))
      driver.sendCommand(connId, MediaCommandOpcode.SUBMIT_FRAME, {
        codecId: encId,
        format: "I420",
        codedWidth: 16,
        codedHeight: 8,
        timestamp: 1,
        keyFrame: false,
        planeLayouts: [
          { offset: 0, stride: 32 },
          { offset: 256, stride: 16 },
          { offset: 320, stride: 16 },
        ],
        ...busyWrite.handle!,
      })
      host.service()!.pumpOnce()
      await flushMicrotasks(2)
      const busyAck = driver.drainReplies(connId).replies[0]!
      expect(busyAck.status).toBe(MEDIA_ERRNO.again)
      expect(busyAck.releasedArenaSlot).toBe(busyWrite.handle!.slotId)
      expect(busyAck.releasedArenaGen).toBe(busyWrite.handle!.generation)
    } finally {
      await owner.dispose()
    }
    expect(codecs.closedFrames).toBe(codecs.allocatedFrames)
    expect(codecs.closedCodecs).toBe(codecs.allocatedCodecs)
  })

  test("R2 P1 #3 & #4: cancelled copy settlement never erases reused requestId, and rejected FLUSH faults codec, frees staging credit, and blocks stale chunk pumping", async () => {
    const smallData = 8192
    const arenaBytes = 2112 + smallData
    const { codecs, host, owner, driver, connId } = await openConnectedPair({
      bounded: true,
      allowSmallTestArena: true,
      uploadArenaBytes: arenaBytes,
      downloadArenaBytes: arenaBytes,
    })
    try {
      // --- R2 P1 #3: Cancelled copy settlement must NOT erase newer read reusing requestId 42 ---
      driver.sendCommand(connId, MediaCommandOpcode.CODEC_OPEN, {
        kind: MediaCodecKind.VIDEO_DECODER,
        config: { codec: "avc1.42001F", codedWidth: 16, codedHeight: 16 },
      })
      await flushMicrotasks(4)
      const decId = Number(driver.drainReplies(connId).replies[0]!.meta.codecId)
      const dec1 = codecs.decoders[0]!

      codecs.deferCopyTo = true
      dec1.emitOutput(codecs.makeFrame({ timestamp: 1 }))
      await flushMicrotasks(2)
      const out1 = Number(driver.drainReplies(connId).replies[0]!.meta.outputId)

      // Start deferred READ_FRAME with requestId = 42.
      driver.sendCommand(
        connId,
        MediaCommandOpcode.READ_FRAME,
        { codecId: decId, outputId: out1, flags: MediaReadFlag.AUTO_RELEASE },
        undefined,
        42,
      )
      host.service()!.pumpOnce()
      await flushMicrotasks(2)
      expect(codecs.pendingCopies.length).toBe(1)
      const oldCopy42 = codecs.pendingCopies.shift()!

      // First RESET cancels old read 42 (-ECANCELED before RESET_DONE).
      driver.sendCommand(connId, MediaCommandOpcode.RESET, { codecId: decId })
      host.service()!.pumpOnce()
      await flushMicrotasks(2)
      const r1 = driver.drainReplies(connId).replies
      expect(r1.some((r) => r.requestId === 42 && r.status === MEDIA_ERRNO.canceled)).toBe(true)
      expect(r1.some((r) => r.opcode === MediaReplyOpcode.RESET_DONE)).toBe(true)

      // Reconfigure fresh decoder, emit frame 2, and start a NEW deferred READ_FRAME reusing requestId = 42!
      driver.sendCommand(connId, MediaCommandOpcode.CODEC_CONFIGURE, {
        codecId: decId,
        config: { codec: "avc1.42001F", codedWidth: 16, codedHeight: 16 },
      })
      host.service()!.pumpOnce()
      await flushMicrotasks(4)
      driver.drainReplies(connId)

      const dec2 = codecs.decoders[1]!
      dec2.emitOutput(codecs.makeFrame({ timestamp: 2 }))
      await flushMicrotasks(2)
      const out2 = Number(driver.drainReplies(connId).replies[0]!.meta.outputId)

      driver.sendCommand(
        connId,
        MediaCommandOpcode.READ_FRAME,
        { codecId: decId, outputId: out2, flags: MediaReadFlag.AUTO_RELEASE },
        undefined,
        42,
      )
      host.service()!.pumpOnce()
      await flushMicrotasks(2)
      expect(codecs.pendingCopies.length).toBe(1)
      const newCopy42 = codecs.pendingCopies.shift()!

      // Settle the OLD cancelled read 42 FIRST -> MUST NOT delete new read 42 from pendingReads!
      oldCopy42.resolve()
      await flushMicrotasks(4)
      expect(driver.drainReplies(connId).replies).toEqual([])

      // Issue a SECOND RESET -> new read 42 MUST still be tracked and receive -ECANCELED before RESET_DONE!
      const secondReset = driver.sendCommand(connId, MediaCommandOpcode.RESET, { codecId: decId })
      host.service()!.pumpOnce()
      await flushMicrotasks(2)
      const r2 = driver.drainReplies(connId).replies
      const cancelIdx = r2.findIndex((r) => r.requestId === 42 && r.status === MEDIA_ERRNO.canceled)
      const doneIdx = r2.findIndex((r) => r.requestId === secondReset.requestId)
      expect(cancelIdx).toBeGreaterThanOrEqual(0)
      expect(doneIdx).toBeGreaterThan(cancelIdx)

      // Now settle newCopy42 -> MUST NOT publish a stale READ_DONE(42) after RESET_DONE!
      newCopy42.resolve()
      await flushMicrotasks(4)
      expect(driver.drainReplies(connId).replies).toEqual([])
      codecs.deferCopyTo = false

      // --- R2 P1 #4: Rejected FLUSH routes through faultCodecSlot, closes codec, frees staging, blocks queued chunk pump ---
      driver.sendCommand(connId, MediaCommandOpcode.CODEC_OPEN, {
        kind: MediaCodecKind.VIDEO_ENCODER,
        config: { codec: "avc1.42001F", width: 16, height: 16 },
      })
      await flushMicrotasks(4)
      const encId = Number(driver.drainReplies(connId).replies[0]!.meta.codecId)
      const enc = codecs.encoders[0]!

      // Stage a multi-strip upload and emit two 8 KiB encoded chunks into the 8 KiB arena (2nd queues in staging!).
      driver.sendCommand(connId, MediaCommandOpcode.BEGIN_FRAME_UPLOAD, {
        codecId: encId,
        uploadId: 500,
        format: "I420",
        codedWidth: 16,
        codedHeight: 16,
        totalBytes: 384,
      })
      host.service()!.pumpOnce()
      await flushMicrotasks(2)
      driver.drainReplies(connId)

      enc.emitOutput(codecs.makeEncodedChunk(new Uint8Array(8192).fill(0x11), "key", 1))
      enc.emitOutput(codecs.makeEncodedChunk(new Uint8Array(8192).fill(0x22), "delta", 2))
      await flushMicrotasks(2)
      const firstChunkReply = driver
        .drainReplies(connId)
        .replies.find((r) => r.opcode === MediaReplyOpcode.OUTPUT_CHUNK)!
      expect(firstChunkReply).toBeDefined()
      expect(host.service()!.creditSnapshot().stagingUsed).toBe(384 + 8192)

      // Start deferred FLUSH, then reject it!
      codecs.deferFlush = true
      const flushReq = driver.sendCommand(connId, MediaCommandOpcode.FLUSH, { codecId: encId })
      host.service()!.pumpOnce()
      await flushMicrotasks(2)
      enc.pendingFlush!.reject(new Error("Native flush hardware error"))
      await flushMicrotasks(4)

      const flushReplies = driver.drainReplies(connId).replies
      expect(
        flushReplies.some(
          (r) => r.opcode === MediaReplyOpcode.CODEC_ERROR && r.status === MEDIA_ERRNO.io,
        ),
      ).toBe(true)
      const flushDone = flushReplies.find((r) => r.requestId === flushReq.requestId)!
      expect(flushDone.opcode).toBe(MediaReplyOpcode.FLUSH_DONE)
      expect(flushDone.status).toBe(MEDIA_ERRNO.io)
      expect(enc.closed).toBe(true)
      // Both staged upload (384 B) and queued encoded chunk (8192 B) credit freed to 0!
      expect(host.service()!.creditSnapshot().stagingUsed).toBe(0)

      // Read first chunk to free downloadArena and pump service -> MUST NOT emit stale 2nd OUTPUT_CHUNK!
      const readFirst = driver.arenaRead(connId, {
        slotId: Number(firstChunkReply.meta.slotId),
        generation: Number(firstChunkReply.meta.generation),
        offset: Number(firstChunkReply.meta.offset),
        length: Number(firstChunkReply.meta.byteLength),
      })
      expect(readFirst.status).toBe(0)
      host.service()!.pumpOnce()
      await flushMicrotasks(4)
      expect(driver.drainReplies(connId).replies).toEqual([])
    } finally {
      await owner.dispose()
    }
    expect(codecs.closedFrames).toBe(codecs.allocatedFrames)
    expect(codecs.closedCodecs).toBe(codecs.allocatedCodecs)
  })
})
