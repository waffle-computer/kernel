import {
  AUDIO_DEFAULT_QUANTUM_FRAMES,
  AUDIO_HEADER_BYTES,
  AUDIO_HEADER_WORDS,
  AUDIO_SAMPLE_BYTES,
  AUDIO_WORKLET_PROCESSOR_NAME,
  AudioAtomicFlag,
  AudioAtomicValue,
  AudioDirection,
  AudioDrainState,
  AudioHeaderWord,
  AudioWorkletMessageType,
  AudioWorkletReplyType,
  AudioWorkletSlotState,
  drainStateOf,
  isForwardDropTarget,
  packDrainWord,
  type AudioWorkletCommand,
  type AudioWorkletReply,
} from "./protocol.js"

interface AttachedWorkletSlot {
  readonly slotKey: number
  readonly generation: number
  readonly direction: AudioDirection
  readonly header: Int32Array
  readonly pcm: Float32Array
}

interface WorkletPortLike {
  onmessage: ((event: { readonly data: unknown }) => void) | null
  postMessage(message: AudioWorkletReply): void
}

interface AudioWorkletProcessorBase {
  readonly port: WorkletPortLike
  process(
    inputs: readonly (readonly Float32Array[])[],
    outputs: readonly (readonly Float32Array[])[],
  ): boolean
}

interface AudioWorkletProcessorCtor {
  new (): AudioWorkletProcessorBase
}

interface AudioWorkletGlobalLike {
  readonly AudioWorkletProcessor?: AudioWorkletProcessorCtor
  readonly registerProcessor?: (name: string, processorCtor: AudioWorkletProcessorCtor) => void
}

const UNROLL_STEP = 4
const UINT32_OVERFLOW_GUARD = 0

function bumpWake(header: Int32Array): void {
  Atomics.add(header, AudioHeaderWord.WAKE, AudioAtomicValue.ONE)
  Atomics.notify(header, AudioHeaderWord.WAKE)
}

function recordFramesProcessed(header: Int32Array, count: number): void {
  if (count <= 0) return
  const prevLo = Atomics.load(header, AudioHeaderWord.FRAMES_PROCESSED_LO) >>> 0
  const nextLo = (prevLo + count) >>> 0
  if (nextLo < prevLo) {
    const nextHi = ((Atomics.load(header, AudioHeaderWord.FRAMES_PROCESSED_HI_PRE) >>> 0) + 1) | 0
    Atomics.store(header, AudioHeaderWord.FRAMES_PROCESSED_HI_PRE, nextHi)
    Atomics.store(header, AudioHeaderWord.FRAMES_PROCESSED_LO, nextLo | 0)
    Atomics.store(header, AudioHeaderWord.FRAMES_PROCESSED_HI_POST, nextHi)
    return
  }
  Atomics.store(header, AudioHeaderWord.FRAMES_PROCESSED_LO, nextLo | 0)
}

function mixDeinterleaveStereo(
  pcm: Float32Array,
  readFrame: number,
  mask: number,
  frameCount: number,
  outL: Float32Array,
  outR: Float32Array,
): void {
  let frame = 0
  const unrolledEnd = frameCount - (frameCount % UNROLL_STEP)
  for (; frame < unrolledEnd; frame += UNROLL_STEP) {
    const i0 = ((readFrame + frame) & mask) * 2
    const i1 = ((readFrame + frame + 1) & mask) * 2
    const i2 = ((readFrame + frame + 2) & mask) * 2
    const i3 = ((readFrame + frame + 3) & mask) * 2
    outL[frame]! += pcm[i0]!
    outR[frame]! += pcm[i0 + 1]!
    outL[frame + 1]! += pcm[i1]!
    outR[frame + 1]! += pcm[i1 + 1]!
    outL[frame + 2]! += pcm[i2]!
    outR[frame + 2]! += pcm[i2 + 1]!
    outL[frame + 3]! += pcm[i3]!
    outR[frame + 3]! += pcm[i3 + 1]!
  }
  for (; frame < frameCount; frame++) {
    const idx = ((readFrame + frame) & mask) * 2
    outL[frame]! += pcm[idx]!
    outR[frame]! += pcm[idx + 1]!
  }
}

function mixDeinterleaveMono(
  pcm: Float32Array,
  readFrame: number,
  mask: number,
  frameCount: number,
  out0: Float32Array,
): void {
  let frame = 0
  const unrolledEnd = frameCount - (frameCount % UNROLL_STEP)
  for (; frame < unrolledEnd; frame += UNROLL_STEP) {
    out0[frame]! += pcm[(readFrame + frame) & mask]!
    out0[frame + 1]! += pcm[(readFrame + frame + 1) & mask]!
    out0[frame + 2]! += pcm[(readFrame + frame + 2) & mask]!
    out0[frame + 3]! += pcm[(readFrame + frame + 3) & mask]!
  }
  for (; frame < frameCount; frame++) {
    out0[frame]! += pcm[(readFrame + frame) & mask]!
  }
}

function mixDeinterleaveGeneral(
  pcm: Float32Array,
  readFrame: number,
  mask: number,
  frameCount: number,
  channels: number,
  output: readonly Float32Array[],
): void {
  const activeChannels = channels < output.length ? channels : output.length
  for (let ch = 0; ch < activeChannels; ch++) {
    const channelOut = output[ch]!
    let frame = 0
    const unrolledEnd = frameCount - (frameCount % UNROLL_STEP)
    for (; frame < unrolledEnd; frame += UNROLL_STEP) {
      channelOut[frame]! += pcm[((readFrame + frame) & mask) * channels + ch]!
      channelOut[frame + 1]! += pcm[((readFrame + frame + 1) & mask) * channels + ch]!
      channelOut[frame + 2]! += pcm[((readFrame + frame + 2) & mask) * channels + ch]!
      channelOut[frame + 3]! += pcm[((readFrame + frame + 3) & mask) * channels + ch]!
    }
    for (; frame < frameCount; frame++) {
      channelOut[frame]! += pcm[((readFrame + frame) & mask) * channels + ch]!
    }
  }
}

function mixPlaybackFrames(
  pcm: Float32Array,
  readFrame: number,
  mask: number,
  frameCount: number,
  channels: number,
  output: readonly Float32Array[] | undefined,
): void {
  if (!output || output.length === 0 || frameCount <= 0) return
  if (channels === 2 && output.length >= 2) {
    mixDeinterleaveStereo(pcm, readFrame, mask, frameCount, output[0]!, output[1]!)
    return
  }
  if (channels === 1 && output.length >= 1) {
    mixDeinterleaveMono(pcm, readFrame, mask, frameCount, output[0]!)
    return
  }
  mixDeinterleaveGeneral(pcm, readFrame, mask, frameCount, channels, output)
}

function interleaveCaptureFrames(
  input: readonly Float32Array[],
  pcm: Float32Array,
  writeFrame: number,
  mask: number,
  frameCount: number,
  channels: number,
): void {
  const inputChannels = input.length
  for (let frame = 0; frame < frameCount; frame++) {
    const base = ((writeFrame + frame) & mask) * channels
    for (let ch = 0; ch < channels; ch++) {
      const source = ch < inputChannels ? input[ch] : undefined
      pcm[base + ch] = source ? source[frame]! : 0
    }
  }
}

function applyPendingPlaybackDrop(header: Int32Array): void {
  const dropSeq = Atomics.load(header, AudioHeaderWord.DROP_SEQ)
  const applied = Atomics.load(header, AudioHeaderWord.WORKLET_APPLIED_DROP_SEQ)
  if (dropSeq === applied) return
  const target = Atomics.load(header, AudioHeaderWord.DROP_TARGET_FRAME) >>> 0
  const readFrame = Atomics.load(header, AudioHeaderWord.WORKLET_INDEX) >>> 0
  const writeFrame = Atomics.load(header, AudioHeaderWord.GUEST_INDEX) >>> 0
  if (isForwardDropTarget(target, readFrame, writeFrame)) {
    Atomics.store(header, AudioHeaderWord.WORKLET_INDEX, target | 0)
    Atomics.store(header, AudioHeaderWord.STARTED, AudioAtomicFlag.CLEAR)
  }
  Atomics.store(header, AudioHeaderWord.WORKLET_APPLIED_DROP_SEQ, dropSeq)
  bumpWake(header)
}

function completeDrain(header: Int32Array, expectedDrainWord: number): void {
  const epoch = expectedDrainWord >>> AudioDrainState.EPOCH_SHIFT
  const completedWord = packDrainWord(epoch, AudioDrainState.DRAINED)
  const previous = Atomics.compareExchange(
    header,
    AudioHeaderWord.DRAIN_STATE,
    expectedDrainWord,
    completedWord,
  )
  if (previous === expectedDrainWord) {
    Atomics.store(header, AudioHeaderWord.STARTED, AudioAtomicFlag.CLEAR)
  }
  bumpWake(header)
}

function processPlaybackDrain(
  slot: AttachedWorkletSlot,
  output: readonly Float32Array[] | undefined,
  quantum: number,
  readFrame: number,
  available: number,
  mask: number,
  channels: number,
  drainWord: number,
): void {
  const header = slot.header
  if (available === 0) {
    completeDrain(header, drainWord)
    return
  }
  if (available < quantum) {
    mixPlaybackFrames(slot.pcm, readFrame, mask, available, channels, output)
    Atomics.store(header, AudioHeaderWord.WORKLET_INDEX, (readFrame + available) | 0)
    recordFramesProcessed(header, available)
    completeDrain(header, drainWord)
    return
  }
  Atomics.store(header, AudioHeaderWord.STARTED, AudioAtomicFlag.SET)
  mixPlaybackFrames(slot.pcm, readFrame, mask, quantum, channels, output)
  Atomics.store(header, AudioHeaderWord.WORKLET_INDEX, (readFrame + quantum) | 0)
  recordFramesProcessed(header, quantum)
  if (available === quantum) {
    completeDrain(header, drainWord)
    return
  }
  bumpWake(header)
}

function processPlaybackSlot(
  slot: AttachedWorkletSlot,
  output: readonly Float32Array[] | undefined,
  quantum: number,
): void {
  const header = slot.header
  applyPendingPlaybackDrop(header)
  const capacity = Atomics.load(header, AudioHeaderWord.CAPACITY_FRAMES) >>> 0
  const channels = Atomics.load(header, AudioHeaderWord.CHANNELS) >>> 0
  if (capacity === 0 || channels === 0) return
  const mask = capacity - 1
  // Observe drain request (with epoch) BEFORE sampling GUEST_INDEX so we never pair a freshly
  // requested drain with a stale pre-write frame count or complete a newer drain epoch via ABA.
  const drainWord = Atomics.load(header, AudioHeaderWord.DRAIN_STATE)
  const writeFrame = Atomics.load(header, AudioHeaderWord.GUEST_INDEX) >>> 0
  const readFrame = Atomics.load(header, AudioHeaderWord.WORKLET_INDEX) >>> 0
  const rawAvailable = (writeFrame - readFrame) >>> 0
  const available = rawAvailable > capacity ? capacity : rawAvailable
  if (drainStateOf(drainWord) === AudioDrainState.DRAINING) {
    processPlaybackDrain(slot, output, quantum, readFrame, available, mask, channels, drainWord)
    return
  }
  const started = Atomics.load(header, AudioHeaderWord.STARTED)
  if (started === AudioAtomicFlag.CLEAR) {
    const prefill = Atomics.load(header, AudioHeaderWord.PREFILL_FRAMES) >>> 0
    if (available < prefill) return
    Atomics.store(header, AudioHeaderWord.STARTED, AudioAtomicFlag.SET)
  }
  if (available < quantum) {
    Atomics.add(header, AudioHeaderWord.XRUNS, AudioAtomicValue.ONE)
    bumpWake(header)
    return
  }
  mixPlaybackFrames(slot.pcm, readFrame, mask, quantum, channels, output)
  Atomics.store(header, AudioHeaderWord.WORKLET_INDEX, (readFrame + quantum) | 0)
  recordFramesProcessed(header, quantum)
  bumpWake(header)
}

function processCaptureSlot(
  slot: AttachedWorkletSlot,
  input: readonly Float32Array[],
  quantum: number,
): void {
  const header = slot.header
  const capacity = Atomics.load(header, AudioHeaderWord.CAPACITY_FRAMES) >>> 0
  const channels = Atomics.load(header, AudioHeaderWord.CHANNELS) >>> 0
  if (capacity === 0 || channels === 0) return
  const mask = capacity - 1
  const writeFrame = Atomics.load(header, AudioHeaderWord.WORKLET_INDEX) >>> 0
  const readFrame = Atomics.load(header, AudioHeaderWord.GUEST_INDEX) >>> 0
  const available = (writeFrame - readFrame) >>> 0
  const free = available >= capacity ? UINT32_OVERFLOW_GUARD : capacity - available
  if (free < quantum) {
    Atomics.add(header, AudioHeaderWord.XRUNS, AudioAtomicValue.ONE)
    bumpWake(header)
    return
  }
  interleaveCaptureFrames(input, slot.pcm, writeFrame, mask, quantum, channels)
  Atomics.store(header, AudioHeaderWord.WORKLET_INDEX, (writeFrame + quantum) | 0)
  recordFramesProcessed(header, quantum)
  bumpWake(header)
}

function isWorkletCommand(value: unknown): value is AudioWorkletCommand {
  return typeof value === "object" && value !== null && "type" in value
}

/**
 * Pure, zero-allocation mixer core shared between the real `AudioWorkletProcessor` and
 * deterministic unit tests. Never calls `Atomics.wait` or `performance.now()`.
 */
export class WaffleAudioMixerEngine {
  private readonly playbackSlots: AttachedWorkletSlot[] = []
  private readonly captureSlots: AttachedWorkletSlot[] = []
  private shuttingDown = false
  private lastLatencyUs = 0

  constructor(private readonly reply: (message: AudioWorkletReply) => void) {}

  get attachedPlaybackCount(): number {
    return this.playbackSlots.length
  }

  get attachedCaptureCount(): number {
    return this.captureSlots.length
  }

  handleCommand(raw: unknown): void {
    if (!isWorkletCommand(raw)) return
    switch (raw.type) {
      case AudioWorkletMessageType.ATTACH:
        this.attach(raw.slotKey, raw.generation, raw.direction, raw.buffer)
        return
      case AudioWorkletMessageType.DETACH:
        this.detach(raw.slotKey, raw.generation)
        return
      case AudioWorkletMessageType.SET_LATENCY:
        this.updateLatency(raw.outputLatencyUs)
        return
      case AudioWorkletMessageType.SHUTDOWN:
        this.shutdown()
        return
    }
  }

  /** Wait-free audio render callback. Returns strict boolean `true` while live, `false` on shutdown. */
  process(
    inputs: readonly (readonly Float32Array[])[],
    outputs: readonly (readonly Float32Array[])[],
  ): boolean {
    if (this.shuttingDown) return false
    const output = outputs[0]
    const quantum =
      output && output[0] && output[0].length > 0 ? output[0].length : AUDIO_DEFAULT_QUANTUM_FRAMES
    if (output) {
      for (let ch = 0; ch < output.length; ch++) {
        output[ch]!.fill(0)
      }
    }
    const playbackCount = this.playbackSlots.length
    for (let idx = 0; idx < playbackCount; idx++) {
      processPlaybackSlot(this.playbackSlots[idx]!, output, quantum)
    }
    const input = inputs[0]
    if (input && input.length > 0 && input[0] && input[0].length > 0) {
      const inputFrames = input[0].length
      const captureCount = this.captureSlots.length
      for (let idx = 0; idx < captureCount; idx++) {
        processCaptureSlot(this.captureSlots[idx]!, input, inputFrames)
      }
    }
    return true
  }

  private attach(
    slotKey: number,
    generation: number,
    direction: AudioDirection,
    buffer: SharedArrayBuffer,
  ): void {
    if (this.shuttingDown) {
      this.reply({
        type: AudioWorkletReplyType.ATTACH_ACK,
        slotKey,
        generation,
        ok: false,
      })
      return
    }
    const dataBytes = buffer.byteLength - AUDIO_HEADER_BYTES
    const header = new Int32Array(buffer, 0, AUDIO_HEADER_WORDS)
    const pcm = new Float32Array(buffer, AUDIO_HEADER_BYTES, dataBytes / AUDIO_SAMPLE_BYTES)
    const list = direction === AudioDirection.PLAYBACK ? this.playbackSlots : this.captureSlots
    this.removeFromList(list, slotKey)
    if (this.lastLatencyUs > 0) {
      Atomics.store(header, AudioHeaderWord.OUTPUT_LATENCY_US, this.lastLatencyUs | 0)
    }
    Atomics.store(header, AudioHeaderWord.WORKLET_STATE, AudioWorkletSlotState.ATTACHED)
    list.push({ slotKey, generation, direction, header, pcm })
    this.reply({
      type: AudioWorkletReplyType.ATTACH_ACK,
      slotKey,
      generation,
      ok: true,
    })
  }

  private detach(slotKey: number, generation: number): void {
    const removed =
      this.removeFromList(this.playbackSlots, slotKey) ??
      this.removeFromList(this.captureSlots, slotKey)
    if (removed) {
      Atomics.store(removed.header, AudioHeaderWord.WORKLET_STATE, AudioWorkletSlotState.DETACHED)
      bumpWake(removed.header)
    }
    this.reply({
      type: AudioWorkletReplyType.DETACH_ACK,
      slotKey,
      generation,
    })
  }

  private updateLatency(outputLatencyUs: number): void {
    const clamped = outputLatencyUs > 0 ? Math.floor(outputLatencyUs) | 0 : 0
    this.lastLatencyUs = clamped
    for (let idx = 0; idx < this.playbackSlots.length; idx++) {
      Atomics.store(this.playbackSlots[idx]!.header, AudioHeaderWord.OUTPUT_LATENCY_US, clamped)
    }
    for (let idx = 0; idx < this.captureSlots.length; idx++) {
      Atomics.store(this.captureSlots[idx]!.header, AudioHeaderWord.OUTPUT_LATENCY_US, clamped)
    }
  }

  private shutdown(): void {
    this.shuttingDown = true
    this.detachAll(this.playbackSlots)
    this.detachAll(this.captureSlots)
    this.reply({ type: AudioWorkletReplyType.SHUTDOWN_ACK })
  }

  private detachAll(list: AttachedWorkletSlot[]): void {
    for (let idx = 0; idx < list.length; idx++) {
      const slot = list[idx]!
      Atomics.store(slot.header, AudioHeaderWord.WORKLET_STATE, AudioWorkletSlotState.DETACHED)
      bumpWake(slot.header)
    }
    list.length = 0
  }

  private removeFromList(
    list: AttachedWorkletSlot[],
    slotKey: number,
  ): AttachedWorkletSlot | undefined {
    for (let idx = 0; idx < list.length; idx++) {
      if (list[idx]!.slotKey !== slotKey) continue
      const removed = list[idx]!
      list.splice(idx, 1)
      return removed
    }
    return undefined
  }
}

function registerMixerWorklet(): void {
  const scope = globalThis as AudioWorkletGlobalLike
  const BaseProcessor = scope.AudioWorkletProcessor
  const register = scope.registerProcessor
  if (typeof BaseProcessor !== "function" || typeof register !== "function") return

  class WaffleAudioMixerProcessor extends BaseProcessor {
    private readonly engine: WaffleAudioMixerEngine

    constructor() {
      super()
      this.engine = new WaffleAudioMixerEngine((message) => {
        this.port.postMessage(message)
      })
      this.port.onmessage = (event) => {
        this.engine.handleCommand(event.data)
      }
    }

    override process(
      inputs: readonly (readonly Float32Array[])[],
      outputs: readonly (readonly Float32Array[])[],
    ): boolean {
      return this.engine.process(inputs, outputs)
    }
  }

  register(AUDIO_WORKLET_PROCESSOR_NAME, WaffleAudioMixerProcessor)
}

registerMixerWorklet()
