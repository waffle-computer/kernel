import { expect, test } from "bun:test"
import {
  AUDIO_DEFAULT_QUANTUM_FRAMES,
  AUDIO_HEADER_BYTES,
  AUDIO_LIMITS,
  AUDIO_SAMPLE_BYTES,
  AudioContextStateCode,
  AudioDirection,
  AudioDrainState,
  AudioHeaderWord,
  AudioSlotState,
  AudioWorkletMessageType,
} from "../browser/audio/protocol.js"
import { AudioPcmRing, initializeAudioSlotBuffer } from "../browser/audio/ring.js"
import { WaffleAudioMixerEngine } from "../browser/audio/mixer-engine.js"

const QUANTUM = AUDIO_DEFAULT_QUANTUM_FRAMES
const CAPACITY = 512

function openStream(engine: WaffleAudioMixerEngine, direction: AudioDirection, channels: number) {
  const slotBytes = AUDIO_LIMITS.defaultSlotBytes
  const buffer = new SharedArrayBuffer(AUDIO_HEADER_BYTES + slotBytes)
  initializeAudioSlotBuffer(buffer, 0, direction, slotBytes, AudioContextStateCode.RUNNING)
  const ring = new AudioPcmRing(buffer)
  Atomics.store(ring.header, AudioHeaderWord.SLOT_STATE, AudioSlotState.OPEN)
  Atomics.store(ring.header, AudioHeaderWord.CHANNELS, channels)
  Atomics.store(ring.header, AudioHeaderWord.CAPACITY_FRAMES, CAPACITY)
  Atomics.store(ring.header, AudioHeaderWord.QUANTUM_FRAMES, QUANTUM)
  // Near the end of the ring, so that one quantum wraps.
  Atomics.store(ring.header, AudioHeaderWord.GUEST_INDEX, CAPACITY - 3)
  Atomics.store(ring.header, AudioHeaderWord.WORKLET_INDEX, CAPACITY - 3)
  engine.handleCommand({
    type: AudioWorkletMessageType.ATTACH,
    slotKey: 1,
    generation: 1,
    direction,
    buffer,
  })
  return ring
}

/** Plays one frame value per channel for `frames` frames and returns what the two speakers get. */
function play(levels: readonly number[], frames = QUANTUM) {
  const engine = new WaffleAudioMixerEngine(() => {})
  const ring = openStream(engine, AudioDirection.PLAYBACK, levels.length)
  const pcm = new Float32Array(frames * levels.length)
  for (let i = 0; i < pcm.length; i++) pcm[i] = levels[i % levels.length]!
  expect(ring.writePlaybackBytes(new Uint8Array(pcm.buffer), frames)).toBe(frames)
  Atomics.store(ring.header, AudioHeaderWord.DRAIN_STATE, AudioDrainState.DRAINING)
  const left = new Float32Array(QUANTUM)
  const right = new Float32Array(QUANTUM)
  engine.process([], [[left, right]])
  return { left, right }
}

function expectLevel(samples: Float32Array, level: number, frames = QUANTUM): void {
  for (let i = 0; i < frames; i++) expect(samples[i]).toBeCloseTo(level, 6)
  for (let i = frames; i < samples.length; i++) expect(samples[i]).toBe(0)
}

const SIDE = Math.SQRT1_2
for (const { name, levels, left, right } of [
  { name: "mono on both sides", levels: [0.5], left: 0.5, right: 0.5 },
  { name: "stereo unchanged", levels: [0.5, -0.25], left: 0.5, right: -0.25 },
  { name: "four channels", levels: [0.5, 0.25, 0.125, -0.5], left: 0.3125, right: -0.125 },
  {
    name: "5.1 with its center and without its low frequencies",
    levels: [0.1, 0.2, 0.3, 0.9, 0.05, -0.1],
    left: 0.1 + SIDE * (0.3 + 0.05),
    right: 0.2 + SIDE * (0.3 - 0.1),
  },
  { name: "the first two of three", levels: [0.5, 0.25, 0.75], left: 0.5, right: 0.25 },
]) {
  test(`two speakers play ${name}`, () => {
    const whole = play(levels)
    expectLevel(whole.left, left)
    expectLevel(whole.right, right)
    // A last piece that is neither a whole quantum nor a multiple of four.
    const piece = play(levels, 67)
    expectLevel(piece.left, left, 67)
    expectLevel(piece.right, right, 67)
  })
}

test("a mono stream adds to what another stream plays", () => {
  const engine = new WaffleAudioMixerEngine(() => {})
  const ring = openStream(engine, AudioDirection.PLAYBACK, 1)
  engine.handleCommand({
    type: AudioWorkletMessageType.ATTACH,
    slotKey: 2,
    generation: 1,
    direction: AudioDirection.PLAYBACK,
    buffer: ring.header.buffer as SharedArrayBuffer,
  })
  ring.writePlaybackBytes(new Uint8Array(new Float32Array(QUANTUM * 2).fill(0.25).buffer), 256)
  const left = new Float32Array(QUANTUM)
  const right = new Float32Array(QUANTUM)
  engine.process([], [[left, right]])
  expectLevel(left, 0.5)
  expectLevel(right, 0.5)
})

function record(microphone: readonly number[], channels: number): number[] {
  const engine = new WaffleAudioMixerEngine(() => {})
  const ring = openStream(engine, AudioDirection.CAPTURE, channels)
  engine.process([microphone.map((level) => new Float32Array(QUANTUM).fill(level))], [[]])
  const bytes = new Uint8Array(QUANTUM * channels * AUDIO_SAMPLE_BYTES)
  expect(ring.readCaptureBytes(bytes, QUANTUM)).toBe(QUANTUM)
  const samples = Array.from(new Float32Array(bytes.buffer))
  const first = samples.slice(0, channels)
  for (let i = 0; i < samples.length; i++) expect(samples[i]).toBe(first[i % channels]!)
  return first
}

test("a recording converts between a mono and a stereo microphone, and keeps other channels", () => {
  expect(record([0.5], 1)).toEqual([0.5])
  expect(record([0.5], 2)).toEqual([0.5, 0.5])
  expect(record([0.5, 0.25], 1)).toEqual([0.375])
  expect(record([0.5, 0.25], 2)).toEqual([0.5, 0.25])
  expect(record([0.5, 0.25], 4)).toEqual([0.5, 0.25, 0, 0])
  expect(record([0.5], 6)).toEqual([0.5, 0, 0, 0, 0, 0])
})
