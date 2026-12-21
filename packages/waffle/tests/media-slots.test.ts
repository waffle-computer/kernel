import { describe, expect, test } from "bun:test"
import {
  MediaCodecState,
  MediaSlotTable,
  rangeKeyOf,
  type MediaCodecSlot,
} from "../browser/media/slots.js"
import {
  MEDIA_ERRNO,
  MEDIA_LIMITS,
  MediaCodecKind,
  RetryDisposition,
} from "../browser/media/protocol.js"
import type { NativeCodecLike, VideoFrameLike } from "../browser/media/codecs.js"

function mockFrame(onClose: () => void): VideoFrameLike {
  return {
    format: "I420",
    codedWidth: 16,
    codedHeight: 16,
    timestamp: 0,
    allocationSize: () => 384,
    copyTo: async () => [],
    close: onClose,
  }
}

function mockCodec(queueSizeRef: { value: number }, onClose: () => void): NativeCodecLike {
  return {
    state: "configured",
    get decodeQueueSize() {
      return queueSizeRef.value
    },
    get encodeQueueSize() {
      return queueSizeRef.value
    },
    configure() {},
    decode() {},
    encode() {},
    flush: async () => {},
    reset() {},
    close: onClose,
  }
}

describe("MediaSlotTable", () => {
  test("enforces per-connection (16) and runtime-wide (32) codec caps and pending probe caps", () => {
    const table = new MediaSlotTable({ bounded: true })
    const conn1Slots: MediaCodecSlot[] = []
    for (let i = 0; i < MEDIA_LIMITS.maxCodecsPerConnection; i++) {
      const slot = table.allocateSlot("c1", MediaCodecKind.VIDEO_DECODER)
      expect(slot).toBeDefined()
      conn1Slots.push(slot!)
    }
    expect(table.allocateSlot("c1", MediaCodecKind.VIDEO_DECODER)).toBeUndefined()

    for (let i = 0; i < MEDIA_LIMITS.maxCodecsPerConnection; i++) {
      expect(table.allocateSlot("c2", MediaCodecKind.AUDIO_ENCODER)).toBeDefined()
    }
    expect(table.totalCodecs).toBe(MEDIA_LIMITS.maxCodecsRuntime)
    expect(table.allocateSlot("c3", MediaCodecKind.AUDIO_DECODER)).toBeUndefined()

    // Closing one slot restores capacity.
    table.closeSlot(conn1Slots[0]!, () => true)
    expect(table.totalCodecs).toBe(MEDIA_LIMITS.maxCodecsRuntime - 1)
    expect(table.allocateSlot("c3", MediaCodecKind.AUDIO_DECODER)).toBeDefined()

    // Pending probe bounds (16 per conn / 32 runtime-wide).
    for (let i = 0; i < MEDIA_LIMITS.maxPendingProbesPerConnection; i++) {
      expect(table.tryBeginProbe("c1")).toBe(true)
    }
    expect(table.tryBeginProbe("c1")).toBe(false)
    for (let i = 0; i < MEDIA_LIMITS.maxPendingProbesPerConnection; i++) {
      expect(table.tryBeginProbe("c2")).toBe(true)
    }
    expect(table.tryBeginProbe("c3")).toBe(false)
    table.endProbe("c1")
    expect(table.tryBeginProbe("c3")).toBe(true)
  })

  test("counts pinned writing/reading outputs in heldOutputs across RESET and reconfigure", () => {
    const table = new MediaSlotTable({ bounded: true })
    const slot = table.allocateSlot("c1", MediaCodecKind.VIDEO_DECODER)!
    const queueRef = { value: 0 }
    let closedInstances = 0
    slot.instance = mockCodec(queueRef, () => {
      closedInstances++
    })
    slot.state = MediaCodecState.CONFIGURED
    slot.needsKeyFrame = false

    let closedFrames = 0
    const records = []
    for (let i = 0; i < MEDIA_LIMITS.maxHeldOutputsBounded; i++) {
      const rec = table.admitDecodedOutput(
        slot,
        "video",
        mockFrame(() => closedFrames++),
      )
      expect(rec).toBeDefined()
      records.push(rec!)
    }

    // 5th output overflows hard maxHeldOutputs and closes immediately.
    let overflowClosed = false
    const overflow = table.admitDecodedOutput(
      slot,
      "video",
      mockFrame(() => {
        overflowClosed = true
      }),
    )
    expect(overflow).toBeUndefined()
    expect(overflowClosed).toBe(true)

    // Pin 2 frames in active writing copyTo and 2 frames in reading downloadArena ranges.
    records[0]!.activeCopies = 1
    records[0]!.pinnedRanges.add(rangeKeyOf(1, 1))
    records[1]!.activeCopies = 1
    records[1]!.pinnedRanges.add(rangeKeyOf(2, 1))
    records[2]!.pinnedRanges.add(rangeKeyOf(3, 1))
    records[3]!.pinnedRanges.add(rangeKeyOf(4, 1))
    slot.pendingFlush = { requestId: 99, epoch: 1, failedErrno: undefined, flushResolved: false }

    // RESET: reading ranges refuse CAS (return false), writing ranges stay pinned.
    const cancelled = table.resetSlot(slot, () => false)
    expect(cancelled).toEqual([99])
    expect(closedInstances).toBe(1)
    expect(slot.codecEpoch).toBe(2)
    expect<string>(slot.state).toBe(MediaCodecState.UNCONFIGURED)
    // All 4 outputs remain counted in heldOutputs across RESET!
    expect(slot.pinnedOutputs.size).toBe(4)
    expect(closedFrames).toBe(2) // records 2 and 3 closed; records 0 and 1 wait for copyTo finish

    // Reconfigure with a fresh codec instance: heldOutputs is STILL 4 -> admit returns -EAGAIN!
    slot.instance = mockCodec(queueRef, () => {
      closedInstances++
    })
    slot.state = MediaCodecState.CONFIGURED
    slot.needsKeyFrame = false
    expect(table.admitCodecInput(slot, undefined, "key")).toEqual({
      ok: false,
      errno: MEDIA_ERRNO.again,
      retryDisposition: RetryDisposition.RETRY_AFTER_DRAIN,
    })

    // Settle copies and release reading ranges -> heldOutputs drops to 0.
    table.releaseRangeKey(slot, rangeKeyOf(1, 1))
    table.finishOutputCopy(slot, records[0]!, true)
    table.releaseRangeKey(slot, rangeKeyOf(2, 1))
    table.finishOutputCopy(slot, records[1]!, true)
    table.releaseRangeKey(slot, rangeKeyOf(3, 1))
    table.releaseRangeKey(slot, rangeKeyOf(4, 1))
    expect(closedFrames).toBe(4)
    expect(slot.pinnedOutputs.size).toBe(0)
    expect(table.admitCodecInput(slot, undefined, "key")).toEqual({ ok: true })
  })

  test("governs input admission live by browserQueueSize and enforces post-configure keyframe rule", () => {
    const table = new MediaSlotTable({ bounded: true })
    const slot = table.allocateSlot("c1", MediaCodecKind.VIDEO_DECODER)!
    const queueRef = { value: 0 }
    slot.instance = mockCodec(queueRef, () => {})
    slot.state = MediaCodecState.CONFIGURED

    // Video decoder rejects delta before first keyframe.
    expect(table.admitCodecInput(slot, undefined, "delta")).toEqual({
      ok: false,
      errno: MEDIA_ERRNO.invalid,
      retryDisposition: RetryDisposition.NONE,
    })
    expect(table.admitCodecInput(slot, undefined, "key")).toEqual({ ok: true })
    slot.needsKeyFrame = false

    // Queue full -> -EAGAIN; dequeue drops queue -> immediately admitted again without flush.
    queueRef.value = slot.maxInFlight
    expect(table.admitCodecInput(slot, undefined, "delta")).toEqual({
      ok: false,
      errno: MEDIA_ERRNO.again,
      retryDisposition: RetryDisposition.RETRY_AFTER_DRAIN,
    })
    queueRef.value = slot.maxInFlight - 1
    expect(table.admitCodecInput(slot, undefined, "delta")).toEqual({ ok: true })
  })
})
