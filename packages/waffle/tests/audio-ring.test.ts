import { describe, expect, test } from "bun:test"
import {
  AUDIO_CACHE_LINE_WORDS,
  AUDIO_DEFAULT_QUANTUM_FRAMES,
  AUDIO_ERRNO,
  AUDIO_HEADER_BYTES,
  AUDIO_HEADER_WORDS,
  AUDIO_LIMITS,
  AUDIO_SAMPLE_BYTES,
  AudioContextStateCode,
  AudioDirection,
  AudioDrainState,
  AudioHeaderWord,
  AudioSlotState,
  AudioWorkletMessageType,
  AudioWorkletReplyType,
  AudioWorkletSlotState,
  computeMaxCapacityFrames,
  computePrefillFrames,
  drainStateOf,
  floorPowerOfTwo,
  isForwardDropTarget,
  nextDrainWord,
  packAudioStreamId,
  packDrainWord,
  resolveCapacityFrames,
  unpackAudioStreamId,
  type AudioWorkletReply,
} from "../browser/audio/protocol.js"
import { AudioPcmRing, initializeAudioSlotBuffer } from "../browser/audio/ring.js"
import { WaffleAudioMixerEngine } from "../browser/audio/mixer-engine.js"

function createConfiguredSlot(
  direction: AudioDirection,
  channels: number,
  capacityFrames: number,
  prefillFrames: number,
  slotBytes = AUDIO_LIMITS.defaultSlotBytes,
) {
  const buffer = new SharedArrayBuffer(AUDIO_HEADER_BYTES + slotBytes)
  initializeAudioSlotBuffer(buffer, 0, direction, slotBytes, AudioContextStateCode.RUNNING)
  const ring = new AudioPcmRing(buffer)
  Atomics.store(ring.header, AudioHeaderWord.SLOT_STATE, AudioSlotState.OPEN)
  Atomics.store(ring.header, AudioHeaderWord.SAMPLE_RATE, 48_000)
  Atomics.store(ring.header, AudioHeaderWord.CHANNELS, channels)
  Atomics.store(ring.header, AudioHeaderWord.CAPACITY_FRAMES, capacityFrames)
  Atomics.store(ring.header, AudioHeaderWord.QUANTUM_FRAMES, AUDIO_DEFAULT_QUANTUM_FRAMES)
  Atomics.store(ring.header, AudioHeaderWord.PREFILL_FRAMES, prefillFrames)
  return { buffer, ring }
}

function makeInterleavedStereoBytes(frameCount: number, startFrame = 0): Uint8Array {
  const floats = new Float32Array(frameCount * 2)
  for (let frame = 0; frame < frameCount; frame++) {
    floats[frame * 2] = (startFrame + frame + 1) * 0.001
    floats[frame * 2 + 1] = -(startFrame + frame + 1) * 0.001
  }
  return new Uint8Array(floats.buffer, floats.byteOffset, floats.byteLength)
}

function attachEngineSlot(
  engine: WaffleAudioMixerEngine,
  slotKey: number,
  generation: number,
  direction: AudioDirection,
  buffer: SharedArrayBuffer,
): void {
  engine.handleCommand({
    type: AudioWorkletMessageType.ATTACH,
    slotKey,
    generation,
    direction,
    buffer,
  })
}

describe("browser/audio protocol layout, handles, and geometry", () => {
  test("separates guest, worklet, lifecycle, and geometry header words onto four 64-byte cache lines", () => {
    expect(AUDIO_HEADER_WORDS).toBe(AUDIO_CACHE_LINE_WORDS * 4)
    expect(AUDIO_HEADER_BYTES).toBe(256)
    expect(AudioHeaderWord.GUEST_INDEX).toBeLessThan(AUDIO_CACHE_LINE_WORDS)
    expect(AudioHeaderWord.DROP_TARGET_FRAME).toBeLessThan(AUDIO_CACHE_LINE_WORDS)
    expect(AudioHeaderWord.WORKLET_INDEX).toBeGreaterThanOrEqual(AUDIO_CACHE_LINE_WORDS)
    expect(AudioHeaderWord.OUTPUT_LATENCY_US).toBeLessThan(AUDIO_CACHE_LINE_WORDS * 2)
    expect(AudioHeaderWord.GENERATION).toBeGreaterThanOrEqual(AUDIO_CACHE_LINE_WORDS * 2)
    expect(AudioHeaderWord.SLOT_REVOKED).toBeLessThan(AUDIO_CACHE_LINE_WORDS * 3)
    expect(AudioHeaderWord.DIRECTION).toBeGreaterThanOrEqual(AUDIO_CACHE_LINE_WORDS * 3)
    expect(AudioHeaderWord.SLOT_INDEX).toBeLessThan(AUDIO_HEADER_WORDS)
  })

  test("packs and unpacks positive 31-bit stream IDs across all 16 slots and 27-bit generation limit", () => {
    for (let slotIndex = 0; slotIndex <= AUDIO_LIMITS.maxSlotIndex; slotIndex++) {
      for (const generation of [1, 2, 1024, 0x0100_0000, AUDIO_LIMITS.maxGeneration]) {
        const packed = packAudioStreamId(slotIndex, generation)
        expect(packed).toBeGreaterThan(0)
        expect(packed).toBeLessThanOrEqual(AUDIO_LIMITS.maxStreamId)
        expect(unpackAudioStreamId(packed)).toEqual({ slotIndex, generation })
      }
    }
    expect(() => packAudioStreamId(-1, 1)).toThrow(RangeError)
    expect(() => packAudioStreamId(16, 1)).toThrow(RangeError)
    expect(() => packAudioStreamId(0, 0)).toThrow(RangeError)
    expect(() => packAudioStreamId(0, AUDIO_LIMITS.maxGeneration + 1)).toThrow(RangeError)
    expect(unpackAudioStreamId(0)).toBeUndefined()
    expect(unpackAudioStreamId(-1)).toBeUndefined()
    expect(unpackAudioStreamId(0x8000_0000)).toBeUndefined()
    expect(unpackAudioStreamId(1.5)).toBeUndefined()
  })

  test("negotiates quantum-aligned power-of-two capacityFrames and bounded prefill", () => {
    expect(floorPowerOfTwo(0)).toBe(0)
    expect(floorPowerOfTwo(16_384)).toBe(16_384)
    expect(floorPowerOfTwo(10_922)).toBe(8_192)

    expect(computeMaxCapacityFrames(128 * 1024, 2)).toBe(16_384)
    expect(computeMaxCapacityFrames(128 * 1024, 3)).toBe(8_192)
    expect(computeMaxCapacityFrames(16 * 1024, 16)).toBe(256)
    expect(computeMaxCapacityFrames(16 * 1024, 32)).toBe(0)
    expect(computeMaxCapacityFrames(128 * 1024, 0)).toBe(0)
    expect(computeMaxCapacityFrames(128 * 1024, 33)).toBe(0)

    expect(resolveCapacityFrames(128 * 1024, 2, 0)).toBe(16_384)
    expect(resolveCapacityFrames(128 * 1024, 2, 512)).toBe(512)
    expect(resolveCapacityFrames(128 * 1024, 2, 128)).toBe(0)
    expect(resolveCapacityFrames(128 * 1024, 2, 384)).toBe(0)
    expect(resolveCapacityFrames(128 * 1024, 2, 32_768)).toBe(0)

    const prefill = computePrefillFrames(48_000, 0.01, 16_384, 128)
    expect(prefill).toBe(512)
    expect(computePrefillFrames(48_000, 0.5, 512, 128)).toBe(384)
    expect(computePrefillFrames(48_000, 0.01, 256, 128)).toBe(128)
  })
})

describe("AudioPcmRing and WaffleAudioMixerEngine", () => {
  test("wraps monotone u32 counters across 0xffff_ffff -> 0 with exact usable capacityFrames", () => {
    const capacity = 512
    const { buffer, ring } = createConfiguredSlot(AudioDirection.PLAYBACK, 2, capacity, 128)
    const start = 0xffff_ff80
    Atomics.store(ring.header, AudioHeaderWord.GUEST_INDEX, start | 0)
    Atomics.store(ring.header, AudioHeaderWord.WORKLET_INDEX, start | 0)

    expect(ring.availableFrames()).toBe(0)
    expect(ring.freeFrames()).toBe(capacity)

    const payload = makeInterleavedStereoBytes(capacity, 0)
    expect(ring.writePlaybackBytes(payload, capacity)).toBe(capacity)
    expect(ring.availableFrames()).toBe(capacity)
    expect(ring.freeFrames()).toBe(0)
    expect(ring.writePlaybackBytes(payload, 1)).toBe(AUDIO_ERRNO.AGAIN)

    const replies: AudioWorkletReply[] = []
    const engine = new WaffleAudioMixerEngine((reply) => replies.push(reply))
    attachEngineSlot(engine, 1, 1, AudioDirection.PLAYBACK, buffer)
    expect(replies[0]).toEqual({
      type: AudioWorkletReplyType.ATTACH_ACK,
      slotKey: 1,
      generation: 1,
      ok: true,
    })

    const outL = new Float32Array(128)
    const outR = new Float32Array(128)
    for (let q = 0; q < 4; q++) {
      expect(engine.process([], [[outL, outR]])).toBe(true)
      for (let i = 0; i < 128; i++) {
        const expected = (q * 128 + i + 1) * 0.001
        expect(Math.abs(outL[i]! - expected)).toBeLessThan(1e-6)
        expect(Math.abs(outR[i]! + expected)).toBeLessThan(1e-6)
      }
    }
    expect(ring.availableFrames()).toBe(0)
    expect(ring.freeFrames()).toBe(capacity)
    expect(ring.framesProcessed()).toBe(512n)
    expect(Atomics.load(ring.header, AudioHeaderWord.WORKLET_INDEX) >>> 0).toBe(
      (start + capacity) >>> 0,
    )
  })

  test("handles FLUSH_DRAIN for 0, 64, 128, and 256 frame clips with exact framesProcessed and zero extra silent quanta", () => {
    for (const clipFrames of [0, 64, 128, 256]) {
      const { buffer, ring } = createConfiguredSlot(AudioDirection.PLAYBACK, 2, 1024, 512)
      const engine = new WaffleAudioMixerEngine(() => {})
      attachEngineSlot(engine, 1, 1, AudioDirection.PLAYBACK, buffer)

      if (clipFrames > 0) {
        const bytes = makeInterleavedStereoBytes(clipFrames, 0)
        expect(ring.writePlaybackBytes(bytes, clipFrames)).toBe(clipFrames)
      }
      Atomics.store(
        ring.header,
        AudioHeaderWord.DRAIN_STATE,
        nextDrainWord(
          Atomics.load(ring.header, AudioHeaderWord.DRAIN_STATE),
          AudioDrainState.DRAINING,
        ),
      )

      const outL = new Float32Array(128)
      const outR = new Float32Array(128)
      const expectedQuanta = clipFrames === 0 ? 1 : Math.ceil(clipFrames / 128)
      const collectedL: number[] = []

      for (let q = 0; q < expectedQuanta; q++) {
        const wakeBefore = Atomics.load(ring.header, AudioHeaderWord.WAKE)
        expect(engine.process([], [[outL, outR]])).toBe(true)
        expect(Atomics.load(ring.header, AudioHeaderWord.WAKE)).toBeGreaterThan(wakeBefore)
        for (let i = 0; i < 128; i++) collectedL.push(outL[i]!)
        if (q < expectedQuanta - 1) {
          expect(drainStateOf(Atomics.load(ring.header, AudioHeaderWord.DRAIN_STATE))).toBe(
            AudioDrainState.DRAINING,
          )
        }
      }

      expect(drainStateOf(Atomics.load(ring.header, AudioHeaderWord.DRAIN_STATE))).toBe(
        AudioDrainState.DRAINED,
      )
      expect(Atomics.load(ring.header, AudioHeaderWord.STARTED)).toBe(0)
      expect(Atomics.load(ring.header, AudioHeaderWord.XRUNS)).toBe(0)
      expect(ring.availableFrames()).toBe(0)
      expect(ring.framesProcessed()).toBe(BigInt(clipFrames))

      for (let i = 0; i < clipFrames; i++) {
        expect(Math.abs(collectedL[i]! - (i + 1) * 0.001)).toBeLessThan(1e-6)
      }
      for (let i = clipFrames; i < collectedL.length; i++) {
        expect(collectedL[i]).toBe(0)
      }

      // Writing new frames clears drained latch cleanly back to IDLE.
      expect(ring.writePlaybackBytes(makeInterleavedStereoBytes(4), 4)).toBe(4)
      expect(drainStateOf(Atomics.load(ring.header, AudioHeaderWord.DRAIN_STATE))).toBe(
        AudioDrainState.IDLE,
      )
    }
  })

  test("drains sequential clips atomically without stale write-index loss or flag gap, and clears PCM outside guestLock", () => {
    const { buffer, ring } = createConfiguredSlot(AudioDirection.PLAYBACK, 2, 1024, 512)
    const engine = new WaffleAudioMixerEngine(() => {})
    attachEngineSlot(engine, 1, 1, AudioDirection.PLAYBACK, buffer)
    const outL = new Float32Array(128)
    const outR = new Float32Array(128)

    // Sequential clips below prefill: 64 frames -> DRAINED, then 64 frames -> DRAINED, then 0 -> DRAINED.
    let expectedTotal = 0n
    for (const clip of [64, 64, 0]) {
      if (clip > 0) {
        expect(
          ring.writePlaybackBytes(makeInterleavedStereoBytes(clip, Number(expectedTotal)), clip),
        ).toBe(clip)
      }
      Atomics.store(
        ring.header,
        AudioHeaderWord.DRAIN_STATE,
        nextDrainWord(
          Atomics.load(ring.header, AudioHeaderWord.DRAIN_STATE),
          AudioDrainState.DRAINING,
        ),
      )
      expect(engine.process([], [[outL, outR]])).toBe(true)
      expectedTotal += BigInt(clip)
      expect(drainStateOf(Atomics.load(ring.header, AudioHeaderWord.DRAIN_STATE))).toBe(
        AudioDrainState.DRAINED,
      )
      expect(ring.availableFrames()).toBe(0)
      expect(ring.framesProcessed()).toBe(expectedTotal)
    }

    // Clear PCM bytes outside guestLock and reset header under reuse.
    expect(ring.writePlaybackBytes(makeInterleavedStereoBytes(16), 16)).toBe(16)
    expect(ring.pcmBytes.some((byte) => byte !== 0)).toBe(true)
    ring.clearPcmBytes()
    expect(ring.pcmBytes.every((byte) => byte === 0)).toBe(true)
    ring.resetHeaderForReuse(2, AudioContextStateCode.RUNNING)
    expect(Atomics.load(ring.header, AudioHeaderWord.GENERATION)).toBe(2)
    expect(Atomics.load(ring.header, AudioHeaderWord.SLOT_STATE)).toBe(AudioSlotState.FREE)
    expect(drainStateOf(Atomics.load(ring.header, AudioHeaderWord.DRAIN_STATE))).toBe(
      AudioDrainState.IDLE,
    )
  })

  test("packed drain epoch prevents ABA race when guest writes a second clip and requests FLUSH_DRAIN mid-quantum", () => {
    // Verify 30-bit epoch wraparound preserves state bits cleanly.
    const wrapped = nextDrainWord(
      packDrainWord(0x3fff_ffff, AudioDrainState.DRAINING),
      AudioDrainState.IDLE,
    )
    expect(drainStateOf(wrapped)).toBe(AudioDrainState.IDLE)
    expect(wrapped >>> AudioDrainState.EPOCH_SHIFT).toBe(0)

    const { buffer, ring } = createConfiguredSlot(AudioDirection.PLAYBACK, 2, 1024, 512)
    const engine = new WaffleAudioMixerEngine(() => {})
    attachEngineSlot(engine, 1, 1, AudioDirection.PLAYBACK, buffer)

    // Write 1st 64-frame clip (0.25) and request FLUSH_DRAIN.
    const clip1 = new Float32Array(64 * 2).fill(0.25)
    expect(ring.writePlaybackBytes(new Uint8Array(clip1.buffer), 64)).toBe(64)
    Atomics.store(
      ring.header,
      AudioHeaderWord.DRAIN_STATE,
      nextDrainWord(
        Atomics.load(ring.header, AudioHeaderWord.DRAIN_STATE),
        AudioDrainState.DRAINING,
      ),
    )

    // Interleave mid-quantum: after the worklet samples clip 1's drainWord & writeFrame and begins
    // mixing sample 0, the guest writes clip 2 (64 frames at 0.5) and calls FLUSH_DRAIN again
    // (DRAINING -> IDLE -> DRAINING with newer epoch) BEFORE clip 1's completeDrain CAS runs!
    const rawOutL1 = new Float32Array(128)
    const outR1 = new Float32Array(128)
    let interleaved = false
    const interceptedOutL1 = new Proxy(rawOutL1, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target)
        return typeof value === "function" ? value.bind(target) : value
      },
      set(target, prop, value) {
        target[prop as unknown as number] = value
        if (!interleaved && prop === "0") {
          interleaved = true
          const clip2 = new Float32Array(64 * 2).fill(0.5)
          expect(ring.writePlaybackBytes(new Uint8Array(clip2.buffer), 64)).toBe(64)
          Atomics.store(
            ring.header,
            AudioHeaderWord.DRAIN_STATE,
            nextDrainWord(
              Atomics.load(ring.header, AudioHeaderWord.DRAIN_STATE),
              AudioDrainState.DRAINING,
            ),
          )
        }
        return true
      },
    })

    expect(engine.process([], [[interceptedOutL1, outR1]])).toBe(true)
    expect(interleaved).toBe(true)
    // Clip 1's stale completeDrain CAS failed cleanly: clip 2 is STILL pending DRAINING!
    expect(drainStateOf(Atomics.load(ring.header, AudioHeaderWord.DRAIN_STATE))).toBe(
      AudioDrainState.DRAINING,
    )
    expect(ring.availableFrames()).toBe(64)
    expect(ring.framesProcessed()).toBe(64n)
    expect(rawOutL1[0]).toBeCloseTo(0.25, 5)
    expect(rawOutL1[63]).toBeCloseTo(0.25, 5)
    expect(rawOutL1[64]).toBe(0)

    // Second quantum renders all 64 frames of clip 2 and completes the newer drain epoch!
    const outL2 = new Float32Array(128)
    const outR2 = new Float32Array(128)
    expect(engine.process([], [[outL2, outR2]])).toBe(true)
    expect(drainStateOf(Atomics.load(ring.header, AudioHeaderWord.DRAIN_STATE))).toBe(
      AudioDrainState.DRAINED,
    )
    expect(ring.availableFrames()).toBe(0)
    expect(ring.framesProcessed()).toBe(128n)
    expect(outL2[0]).toBeCloseTo(0.5, 5)
    expect(outL2[63]).toBeCloseTo(0.5, 5)
    expect(outL2[64]).toBe(0)
  })

  test("prefill latch avoids startup xruns, normal underrun counts xruns without framesProcessed", () => {
    const { buffer, ring } = createConfiguredSlot(AudioDirection.PLAYBACK, 2, 1024, 256)
    const engine = new WaffleAudioMixerEngine(() => {})
    attachEngineSlot(engine, 1, 1, AudioDirection.PLAYBACK, buffer)
    const outL = new Float32Array(128)
    const outR = new Float32Array(128)

    // 128 frames < prefillFrames(256): stays silent, 0 xruns.
    ring.writePlaybackBytes(makeInterleavedStereoBytes(128), 128)
    engine.process([], [[outL, outR]])
    expect(Atomics.load(ring.header, AudioHeaderWord.STARTED)).toBe(0)
    expect(Atomics.load(ring.header, AudioHeaderWord.XRUNS)).toBe(0)
    expect(ring.framesProcessed()).toBe(0n)

    // Add 128 more -> reaches 256 prefill -> starts and consumes 2 quanta.
    ring.writePlaybackBytes(makeInterleavedStereoBytes(128, 128), 128)
    engine.process([], [[outL, outR]])
    expect(Atomics.load(ring.header, AudioHeaderWord.STARTED)).toBe(1)
    engine.process([], [[outL, outR]])
    expect(ring.framesProcessed()).toBe(256n)
    expect(Atomics.load(ring.header, AudioHeaderWord.XRUNS)).toBe(0)

    // Next quantum underruns: emits silence, increments xruns, does not advance framesProcessed.
    engine.process([], [[outL, outR]])
    expect(Atomics.load(ring.header, AudioHeaderWord.XRUNS)).toBe(1)
    expect(ring.framesProcessed()).toBe(256n)
    expect(outL[0]).toBe(0)
  })

  test("enforces forward-only playback DROP including across u32 counter wrap", () => {
    expect(isForwardDropTarget(200, 100, 300)).toBe(true)
    expect(isForwardDropTarget(100, 100, 300)).toBe(true)
    expect(isForwardDropTarget(300, 100, 300)).toBe(true)
    expect(isForwardDropTarget(99, 100, 300)).toBe(false)
    expect(isForwardDropTarget(301, 100, 300)).toBe(false)
    // Across 0xffff_ffff -> 0 wrap: read=0xffff_ff80, write=0x0000_0080 (256 unread).
    expect(isForwardDropTarget(0x0000_0000, 0xffff_ff80, 0x0000_0080)).toBe(true)
    expect(isForwardDropTarget(0xffff_ff00, 0xffff_ff80, 0x0000_0080)).toBe(false)

    const { buffer, ring } = createConfiguredSlot(AudioDirection.PLAYBACK, 2, 1024, 128)
    const engine = new WaffleAudioMixerEngine(() => {})
    attachEngineSlot(engine, 1, 1, AudioDirection.PLAYBACK, buffer)
    const outL = new Float32Array(128)
    const outR = new Float32Array(128)

    const base = 0xffff_ff00
    Atomics.store(ring.header, AudioHeaderWord.GUEST_INDEX, base | 0)
    Atomics.store(ring.header, AudioHeaderWord.WORKLET_INDEX, base | 0)
    ring.writePlaybackBytes(makeInterleavedStereoBytes(512), 512)

    // Simulate a stale DROP target behind current readFrame (worklet already consumed past it).
    engine.process([], [[outL, outR]])
    engine.process([], [[outL, outR]])
    const readAfterTwoQuanta = Atomics.load(ring.header, AudioHeaderWord.WORKLET_INDEX) >>> 0
    expect(readAfterTwoQuanta).toBe((base + 256) >>> 0)

    Atomics.store(ring.header, AudioHeaderWord.DROP_TARGET_FRAME, (base + 128) | 0)
    Atomics.add(ring.header, AudioHeaderWord.DROP_SEQ, 1)
    engine.process([], [[outL, outR]])

    // Worklet ignored stale target (never rewound) and continued forward cleanly.
    expect(Atomics.load(ring.header, AudioHeaderWord.WORKLET_APPLIED_DROP_SEQ)).toBe(1)
    expect(Atomics.load(ring.header, AudioHeaderWord.WORKLET_INDEX) >>> 0).toBe((base + 384) >>> 0)
    expect(ring.availableFrames()).toBeLessThanOrEqual(1024)

    // Valid forward DROP skips remaining unread frames and clears started latch.
    ring.requestDrop()
    engine.process([], [[outL, outR]])
    expect(Atomics.load(ring.header, AudioHeaderWord.WORKLET_APPLIED_DROP_SEQ)).toBe(2)
    expect(Atomics.load(ring.header, AudioHeaderWord.STARTED)).toBe(0)
    expect(ring.availableFrames()).toBe(0)
  })

  test("handles capture interleaving, empty inputs[0], capture DROP, overrun xruns, and shutdown", () => {
    const { buffer, ring } = createConfiguredSlot(AudioDirection.CAPTURE, 2, 256, 128)
    const replies: AudioWorkletReply[] = []
    const engine = new WaffleAudioMixerEngine((reply) => replies.push(reply))
    attachEngineSlot(engine, 7, 1, AudioDirection.CAPTURE, buffer)
    expect(engine.attachedCaptureCount).toBe(1)

    // Empty inputs[0] before mic connects is cleanly ignored.
    expect(engine.process([], [[]])).toBe(true)
    expect(engine.process([[]], [[]])).toBe(true)
    expect(ring.availableFrames()).toBe(0)

    // Feed 2 quanta from mono input into stereo capture slot (both channels get it).
    const monoIn = new Float32Array(128)
    for (let i = 0; i < 128; i++) monoIn[i] = (i + 1) * 0.002
    expect(engine.process([[monoIn]], [[]])).toBe(true)
    expect(engine.process([[monoIn]], [[]])).toBe(true)
    expect(ring.availableFrames()).toBe(256)
    expect(ring.framesProcessed()).toBe(256n)

    // Third quantum overruns full ring.
    expect(engine.process([[monoIn]], [[]])).toBe(true)
    expect(Atomics.load(ring.header, AudioHeaderWord.XRUNS)).toBe(1)

    // Read back interleaved bytes and verify samples.
    const dst = new Uint8Array(128 * 2 * AUDIO_SAMPLE_BYTES)
    expect(ring.readCaptureBytes(dst, 128)).toBe(128)
    const floats = new Float32Array(dst.buffer, dst.byteOffset, 256)
    for (let i = 0; i < 128; i++) {
      expect(Math.abs(floats[i * 2]! - (i + 1) * 0.002)).toBeLessThan(1e-6)
      expect(floats[i * 2 + 1]).toBe(floats[i * 2]!)
    }

    // Capture DROP advances guest readFrame directly to writeFrame.
    ring.requestDrop()
    expect(ring.availableFrames()).toBe(0)
    expect(ring.readCaptureBytes(dst, 1)).toBe(AUDIO_ERRNO.AGAIN)

    // 64-bit framesProcessed carry check across 0xffff_ffff -> 0x1_0000_0000n.
    Atomics.store(ring.header, AudioHeaderWord.FRAMES_PROCESSED_LO, 0xffff_ffc0 | 0)
    expect(engine.process([[monoIn]], [[]])).toBe(true)
    expect(ring.framesProcessed()).toBe(0x1_0000_0040n)

    // Shutdown returns strict boolean false and detaches slots.
    engine.handleCommand({ type: AudioWorkletMessageType.SHUTDOWN })
    expect(Atomics.load(ring.header, AudioHeaderWord.WORKLET_STATE)).toBe(
      AudioWorkletSlotState.DETACHED,
    )
    expect(engine.process([], [[]])).toBe(false)
    expect(replies.at(-1)).toEqual({ type: AudioWorkletReplyType.SHUTDOWN_ACK })
  })
})
