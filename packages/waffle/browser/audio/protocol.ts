import {
  EACCES,
  EAGAIN,
  EBADF,
  EBUSY,
  EINTR,
  EINVAL,
  EIO,
  EMFILE,
  ENODEV,
  ENOMEM,
  ENOTSUP,
  EPIPE,
  ETIMEDOUT,
  SUCCESS,
} from "../../core/control/errno.js"

const isInteger = Number.isInteger
const isFiniteNumber = Number.isFinite
const floor = Math.floor
const ceil = Math.ceil
const max = Math.max
const min = Math.min

/** Wasm import namespace for the browser audio kernel service. */
export const RUNTIME_AUDIO_MODULE = "runtime_audio"

/** Registered AudioWorkletProcessor name for the single shared Waffle mixer. */
export const AUDIO_WORKLET_PROCESSOR_NAME = "waffle-audio-mixer"

/** Shared slot header layout: four 64-byte cache lines separating guest, worklet, lifecycle, and geometry words. */
const AUDIO_CACHE_LINE_BYTES = 64
export const AUDIO_CACHE_LINE_WORDS = 16
export const AUDIO_HEADER_BYTES = AUDIO_CACHE_LINE_BYTES * 4
export const AUDIO_HEADER_WORDS = AUDIO_CACHE_LINE_WORDS * 4

/** Fixed 64-byte grant revocation SAB cell size. */
export const AUDIO_REVOCATION_BYTES = 64
export const AUDIO_REVOCATION_WORDS = 16

export const AUDIO_DEFAULT_QUANTUM_FRAMES = 128
export const AUDIO_SAMPLE_BYTES = 4
export const AUDIO_MIN_CHANNELS = 1
export const AUDIO_MAX_CHANNELS = 32

/** Directional stream caps, ring byte bounds, and packed handle limits. */
export const AUDIO_LIMITS = Object.freeze({
  defaultMaxPlaybackStreams: 1,
  maxPlaybackStreamsPerGrant: 8,
  maxPlaybackStreamsRuntime: 16,
  defaultMaxCaptureStreams: 1,
  maxCaptureStreamsPerGrant: 4,
  maxCaptureStreamsRuntime: 4,
  maxSlotsPerGrant: 12,
  slotIndexBits: 4,
  slotIndexMask: 0x0f,
  maxSlotIndex: 15,
  maxGeneration: 0x7ff_ffff,
  maxStreamId: 0x7fff_ffff,
  defaultSlotBytes: 128 * 1024,
  minSlotBytes: 16 * 1024,
  maxSlotBytes: 1024 * 1024,
  slotBytesAlign: 4096,
  defaultResumeTimeoutMs: 2000,
  defaultDetachTimeoutMs: 1000,
  defaultReuseLockTimeoutMs: 1000,
  waitSliceMs: 10,
  minPrefillQuanta: 4,
  minCapacityQuanta: 2,
} as const)

/** Stream direction values encoded in the ABI and slot header. */
export const AudioDirection = Object.freeze({
  PLAYBACK: 0,
  CAPTURE: 1,
} as const)
export type AudioDirection = (typeof AudioDirection)[keyof typeof AudioDirection]

/** Atomic lock word states for `guestLock` and `ioLock`. */
export const AudioLockState = Object.freeze({
  FREE: 0,
  HELD: 1,
} as const)
export type AudioLockState = (typeof AudioLockState)[keyof typeof AudioLockState]

/** Authoritative per-slot incarnation lifecycle state. */
export const AudioSlotState = Object.freeze({
  FREE: 0,
  OPENING: 1,
  OPEN: 2,
  CLOSING: 3,
  RETIRED: 4,
} as const)
export type AudioSlotState = (typeof AudioSlotState)[keyof typeof AudioSlotState]

/** Worklet-side attachment state for a slot. */
export const AudioWorkletSlotState = Object.freeze({
  DETACHED: 0,
  ATTACHED: 1,
  FAULTED: 2,
} as const)
export type AudioWorkletSlotState =
  (typeof AudioWorkletSlotState)[keyof typeof AudioWorkletSlotState]

/** Open handshake status word values (negative values are negative WASI errnos). */
export const AudioOpenStatus = Object.freeze({
  PENDING: 0,
  READY: 1,
} as const)

/** Numeric `AudioContext.state` codes mirrored into every slot header. */
export const AudioContextStateCode = Object.freeze({
  UNINITIALIZED: 0,
  SUSPENDED: 1,
  RUNNING: 2,
  INTERRUPTED: 3,
  CLOSED: 4,
} as const)
export type AudioContextStateCode =
  (typeof AudioContextStateCode)[keyof typeof AudioContextStateCode]

/** String `AudioContext.state` values exposed on the page owner API. */
export const AudioContextStateName = Object.freeze({
  UNINITIALIZED: "uninitialized",
  SUSPENDED: "suspended",
  RUNNING: "running",
  INTERRUPTED: "interrupted",
  CLOSED: "closed",
} as const)
export type AudioContextStateName =
  (typeof AudioContextStateName)[keyof typeof AudioContextStateName]

/** Int32 cell layout for the 64-byte grant revocation SAB. */
export const AudioRevocationCell = Object.freeze({
  FLAG: 0,
  MIXER_FAULT: 1,
  LIVE: 0,
  REVOKED: 1,
} as const)

/**
 * Single atomic drain state word: `(epoch << 2) | state`.
 * Incrementing the 30-bit monotonic epoch on every guest state change prevents a stale worklet
 * render from completing a newer `FLUSH_DRAIN` request via ABA.
 */
export const AudioDrainState = Object.freeze({
  IDLE: 0,
  DRAINING: 1,
  DRAINED: 2,
  STATE_MASK: 0x3,
  EPOCH_SHIFT: 2,
  EPOCH_STEP: 4,
} as const)
export type AudioDrainState =
  | typeof AudioDrainState.IDLE
  | typeof AudioDrainState.DRAINING
  | typeof AudioDrainState.DRAINED

/** Named atomic flag values avoiding raw numeric literals in Atomics calls. */
export const AudioAtomicFlag = Object.freeze({
  CLEAR: 0,
  SET: 1,
} as const)

/** Named atomic zero/initial constants avoiding raw numeric literals in Atomics calls. */
export const AudioAtomicValue = Object.freeze({
  ZERO: 0,
  INITIAL_GENERATION: 1,
  ONE: 1,
  MINUS_ONE: -1,
} as const)

/** Bitflags for `runtime_audio.open(desc_ptr, out_ptr)`. */
export const AudioOpenFlag = Object.freeze({
  NONE: 0,
  EXACT_RATE: 1,
} as const)

/** Bitflags for `runtime_audio.wait(id, min_frames, timeout_ns, flags)`. */
export const AudioWaitFlag = Object.freeze({
  NONE: 0,
  WAIT_FOR_RESUME: 1,
  WAIT_DRAINED: 2,
} as const)

/** Opcodes for `runtime_audio.control(id, op, arg)`. */
export const AudioControlOp = Object.freeze({
  FLUSH_DRAIN: 1,
  DROP: 2,
} as const)
export type AudioControlOp = (typeof AudioControlOp)[keyof typeof AudioControlOp]

/** Bitflags returned in `runtime_audio.status(id, out_ptr)`. */
export const AudioStatusFlag = Object.freeze({
  NONE: 0,
  DRAINED: 1,
  TERMINAL: 2,
  STARTED: 4,
} as const)

/** Int32 word indices inside the 256-byte shared slot header across four 64-byte cache lines. */
export const AudioHeaderWord = Object.freeze({
  // Cache line 0 (bytes 0..63): guest-owned atomics.
  GUEST_INDEX: 0,
  GUEST_LOCK: 1,
  IO_LOCK: 2,
  IN_FLIGHT_GUEST_OPS: 3,
  DROP_SEQ: 4,
  DROP_TARGET_FRAME: 5,

  // Cache line 1 (bytes 64..127): worklet-owned atomics.
  WORKLET_INDEX: 16,
  STARTED: 17,
  WORKLET_STATE: 18,
  WORKLET_APPLIED_DROP_SEQ: 19,
  FRAMES_PROCESSED_HI_PRE: 20,
  FRAMES_PROCESSED_LO: 21,
  FRAMES_PROCESSED_HI_POST: 22,
  XRUNS: 23,
  OUTPUT_LATENCY_US: 24,

  // Cache line 2 (bytes 128..191): lifecycle, drain, and wake words.
  GENERATION: 32,
  SLOT_STATE: 33,
  OPEN_STATUS: 34,
  WAKE: 35,
  CLOSE_WAKE: 36,
  CONTEXT_STATE: 37,
  TERMINAL_ERRNO: 38,
  SLOT_REVOKED: 39,
  DRAIN_STATE: 40,

  // Cache line 3 (bytes 192..255): negotiated geometry (immutable while OPEN).
  DIRECTION: 48,
  SAMPLE_RATE: 49,
  CHANNELS: 50,
  CAPACITY_FRAMES: 51,
  QUANTUM_FRAMES: 52,
  PREFILL_FRAMES: 53,
  SLOT_BYTES: 54,
  SLOT_INDEX: 55,
} as const)

/** Byte offsets inside the `runtime_audio.open` request struct. */
export const AudioOpenDescLayout = Object.freeze({
  BYTE_LENGTH: 20,
  DIRECTION: 0,
  CHANNELS: 4,
  SAMPLE_RATE: 8,
  RING_FRAMES: 12,
  FLAGS: 16,
} as const)

/** Byte offsets inside the `runtime_audio.open` output struct. */
export const AudioOpenOutLayout = Object.freeze({
  BYTE_LENGTH: 24,
  STREAM_ID: 0,
  SAMPLE_RATE: 4,
  CHANNELS: 8,
  QUANTUM_FRAMES: 12,
  PREFILL_FRAMES: 16,
  CAPACITY_FRAMES: 20,
} as const)

/** Byte offsets inside the `runtime_audio.status` output struct. */
export const AudioStatusOutLayout = Object.freeze({
  BYTE_LENGTH: 32,
  CONTEXT_STATE: 0,
  AVAILABLE_FRAMES: 4,
  FREE_FRAMES: 8,
  XRUNS: 12,
  OUTPUT_LATENCY_US: 16,
  FLAGS: 20,
  FRAMES_PROCESSED: 24,
} as const)

/** Negative WASI errnos returned by `runtime_audio` imports. */
export const AUDIO_ERRNO = Object.freeze({
  OK: SUCCESS,
  ACCES: -EACCES,
  AGAIN: -EAGAIN,
  BADF: -EBADF,
  BUSY: -EBUSY,
  INTR: -EINTR,
  INVAL: -EINVAL,
  IO: -EIO,
  MFILE: -EMFILE,
  NODEV: -ENODEV,
  NOMEM: -ENOMEM,
  NOTSUP: -ENOTSUP,
  PIPE: -EPIPE,
  TIMEDOUT: -ETIMEDOUT,
} as const)

/** Guest -> Page control messages over the per-thread MessagePort. */
export const AudioGuestMessageType = Object.freeze({
  OPEN: "audio-open",
  CANCEL_OPEN: "audio-cancel-open",
  CLOSE: "audio-close",
} as const)

/** Page -> Worklet control messages over `AudioWorkletNode.port`. */
export const AudioWorkletMessageType = Object.freeze({
  ATTACH: "audio-worklet-attach",
  DETACH: "audio-worklet-detach",
  SHUTDOWN: "audio-worklet-shutdown",
  SET_LATENCY: "audio-worklet-set-latency",
} as const)

/** Worklet -> Page reply messages over `AudioWorkletNode.port`. */
export const AudioWorkletReplyType = Object.freeze({
  ATTACH_ACK: "audio-worklet-attach-ack",
  DETACH_ACK: "audio-worklet-detach-ack",
  SHUTDOWN_ACK: "audio-worklet-shutdown-ack",
} as const)

export interface AudioOpenMessage {
  readonly type: typeof AudioGuestMessageType.OPEN
  readonly slotIndex: number
  readonly generation: number
  readonly direction: AudioDirection
  readonly channels: number
  readonly sampleRate: number
  readonly ringFrames: number
  readonly flags: number
}

interface AudioCancelOpenMessage {
  readonly type: typeof AudioGuestMessageType.CANCEL_OPEN
  readonly slotIndex: number
  readonly generation: number
}

interface AudioCloseMessage {
  readonly type: typeof AudioGuestMessageType.CLOSE
  readonly slotIndex: number
  readonly generation: number
}

export type AudioGuestMessage = AudioOpenMessage | AudioCancelOpenMessage | AudioCloseMessage

interface AudioWorkletAttachCommand {
  readonly type: typeof AudioWorkletMessageType.ATTACH
  readonly slotKey: number
  readonly generation: number
  readonly direction: AudioDirection
  readonly buffer: SharedArrayBuffer
}

interface AudioWorkletDetachCommand {
  readonly type: typeof AudioWorkletMessageType.DETACH
  readonly slotKey: number
  readonly generation: number
}

interface AudioWorkletShutdownCommand {
  readonly type: typeof AudioWorkletMessageType.SHUTDOWN
}

interface AudioWorkletLatencyCommand {
  readonly type: typeof AudioWorkletMessageType.SET_LATENCY
  readonly outputLatencyUs: number
}

export type AudioWorkletCommand =
  | AudioWorkletAttachCommand
  | AudioWorkletDetachCommand
  | AudioWorkletShutdownCommand
  | AudioWorkletLatencyCommand

interface AudioWorkletAttachAck {
  readonly type: typeof AudioWorkletReplyType.ATTACH_ACK
  readonly slotKey: number
  readonly generation: number
  readonly ok: boolean
}

interface AudioWorkletDetachAck {
  readonly type: typeof AudioWorkletReplyType.DETACH_ACK
  readonly slotKey: number
  readonly generation: number
}

interface AudioWorkletShutdownAck {
  readonly type: typeof AudioWorkletReplyType.SHUTDOWN_ACK
}

export type AudioWorkletReply =
  | AudioWorkletAttachAck
  | AudioWorkletDetachAck
  | AudioWorkletShutdownAck

/** One pre-attached stream slot backing transferred to guest Workers of an image. */
export interface AudioSlotBacking {
  readonly slotIndex: number
  readonly direction: AudioDirection
  readonly slotBytes: number
  readonly buffer: SharedArrayBuffer
}

/** Cloneable launch authority passed to each guest Worker of an audio-granted image. */
export interface AudioConnection {
  readonly port: MessagePort
  readonly revocation: SharedArrayBuffer
  readonly slots: readonly AudioSlotBacking[]
}

/** Directional capability grant options for `audio.grant(...)`. */
export interface AudioGrantOptions {
  readonly playback?: boolean
  readonly capture?: boolean
  readonly maxPlaybackStreams?: number
  readonly maxCaptureStreams?: number
  readonly slotBytes?: number
}

/** Per-thread MessagePort handle attached to one shared audio grant. */
export interface AudioThreadPort {
  readonly port: MessagePort
  /** Close only this thread's page-side port without revoking the grant or sibling slots. */
  revoke(): void
  /** Close both ends when this thread port was never posted to a guest Worker. */
  closeUnposted(): void
}

/** Public page-owned capability grant for one image (possibly multi-threaded). */
export interface AudioGrant {
  readonly id: number
  readonly playback: boolean
  readonly capture: boolean
  readonly maxPlaybackStreams: number
  readonly maxCaptureStreams: number
  readonly slotBytes: number
  /** Synchronous logical revocation of only this grant's slots; sibling grants stay alive. */
  dispose(): void
  /** Settles strictly when the service side (worklet detach + capture stop) finishes. */
  retired(): Promise<void>
}

/** Internal/broker audio grant handle exposing exact ledger-settlement hooks. */
export interface OwnedAudioGrant extends AudioGrant {
  /** Pre-attached connection for the initial thread; sibling threads call `attachThread()`. */
  readonly connection: AudioConnection
  /** Attach an additional per-thread MessagePort sharing the grant's slots and revocation cell. */
  attachThread(): AudioThreadPort
  /** Whether service retirement completed with full positive detach proof. */
  readonly serviceProven: boolean
  /** Record that the grant's SABs were exposed to an embedder or external Worker. */
  exposeCharges(): void
  /**
   * Finalize ledger charges once the broker has collected all guest Worker exit witnesses.
   * Mirrors `ThreadAttachmentEpoch`:
   * - never-posted (`!everPosted`) rolls back immediately via `undefer()` + `release()`;
   * - positive guest + service proofs call `undefer()` on all charges and `release()` only unexposed ones;
   * - any unproven guest or service proof converts charges into permanent `unproven()` debt.
   */
  settleCharges(outcome: { readonly everPosted: boolean; readonly guestProven: boolean }): void
}

/** Lazy public session factory mirroring `display.createGraphicsSession` for spawned commands. */
export interface AudioSession {
  readonly options: AudioGrantOptions
  /** Lazily mint a grant only when an eligible image (importing `runtime_audio`) actually launches. */
  mintGrant(imageId: number): AudioGrant
  /** Revoke all grants issued by this session without affecting sibling sessions. */
  dispose(): void
}

/** Internal/broker session factory returning `OwnedAudioGrant` handles. */
export interface OwnedAudioSession extends AudioSession {
  /** Lazily mint an owned grant for broker-managed exact-proof settlement. */
  mintGrant(imageId: number): OwnedAudioGrant
}

export interface AudioResumeOptions {
  readonly timeoutMs?: number
}

export interface RuntimeAudio {
  readonly state: AudioContextStateName
  grant(options: AudioGrantOptions): AudioGrant
  createAudioSession(options: AudioGrantOptions, onOpen?: (grant: AudioGrant) => void): AudioSession
  resume(options?: AudioResumeOptions): Promise<AudioContextStateName>
}

export interface AudioOwner {
  readonly audio: RuntimeAudio
  readonly state: AudioContextStateName
  grant(options: AudioGrantOptions): OwnedAudioGrant
  createAudioSession(
    options: AudioGrantOptions,
    onOpen?: (grant: OwnedAudioGrant) => void,
  ): OwnedAudioSession
  resume(options?: AudioResumeOptions): Promise<AudioContextStateName>
  retained(): boolean
  /** Synchronous revocation step run at the start of `runtime.dispose()`. */
  suspend(): void
  /** Global shutdown: revokes all grants, stops capture, shuts down the shared mixer, and closes AudioContext. */
  dispose(): Promise<void>
}

export interface UnpackedAudioStreamId {
  readonly slotIndex: number
  readonly generation: number
}

/** Pack `(slotIndex: 0..15, generation: 1..0x7ff_ffff)` into a positive signed 31-bit i32 handle. */
export function packAudioStreamId(slotIndex: number, generation: number): number {
  if (
    !isInteger(slotIndex) ||
    slotIndex < 0 ||
    slotIndex > AUDIO_LIMITS.maxSlotIndex ||
    !isInteger(generation) ||
    generation < 1 ||
    generation > AUDIO_LIMITS.maxGeneration
  ) {
    throw new RangeError("Invalid audio stream identity")
  }
  return (generation << AUDIO_LIMITS.slotIndexBits) | (slotIndex & AUDIO_LIMITS.slotIndexMask) | 0
}

/** Decode a positive signed 31-bit i32 stream handle back into `(slotIndex, generation)`. */
export function unpackAudioStreamId(streamId: number): UnpackedAudioStreamId | undefined {
  if (!isInteger(streamId) || streamId <= 0 || streamId > AUDIO_LIMITS.maxStreamId) {
    return undefined
  }
  const slotIndex = streamId & AUDIO_LIMITS.slotIndexMask
  const generation = streamId >>> AUDIO_LIMITS.slotIndexBits
  if (generation < 1 || generation > AUDIO_LIMITS.maxGeneration) return undefined
  return { slotIndex, generation }
}

/** Largest power of two `<= value`, or `0` for values `< 1`. */
export function floorPowerOfTwo(value: number): number {
  if (!isFiniteNumber(value) || value < 1) return 0
  const floored = floor(value)
  let power = 1
  while (power * 2 <= floored && power < 0x4000_0000) power *= 2
  return power
}

/** Maximum valid power-of-two frame capacity fitting in `slotBytes` for `channels`, or `0` if invalid. */
export function computeMaxCapacityFrames(
  slotBytes: number,
  channels: number,
  quantumFrames = AUDIO_DEFAULT_QUANTUM_FRAMES,
): number {
  if (
    !isInteger(slotBytes) ||
    slotBytes < AUDIO_LIMITS.minSlotBytes ||
    slotBytes > AUDIO_LIMITS.maxSlotBytes ||
    !isInteger(channels) ||
    channels < AUDIO_MIN_CHANNELS ||
    channels > AUDIO_MAX_CHANNELS ||
    !isInteger(quantumFrames) ||
    quantumFrames < 1 ||
    (quantumFrames & (quantumFrames - 1)) !== 0
  ) {
    return 0
  }
  const frameBytes = channels * AUDIO_SAMPLE_BYTES
  const maxFrames = floorPowerOfTwo(floor(slotBytes / frameBytes))
  const minFrames = quantumFrames * AUDIO_LIMITS.minCapacityQuanta
  if (maxFrames < minFrames || maxFrames % quantumFrames !== 0) return 0
  return maxFrames
}

/** Validate and resolve requested `ringFrames` (`0` = use max) against `slotBytes` and `channels`. */
export function resolveCapacityFrames(
  slotBytes: number,
  channels: number,
  requestedRingFrames: number,
  quantumFrames = AUDIO_DEFAULT_QUANTUM_FRAMES,
): number {
  const maxFrames = computeMaxCapacityFrames(slotBytes, channels, quantumFrames)
  if (maxFrames === 0) return 0
  if (requestedRingFrames === 0) return maxFrames
  const minFrames = quantumFrames * AUDIO_LIMITS.minCapacityQuanta
  if (
    !isInteger(requestedRingFrames) ||
    requestedRingFrames < minFrames ||
    requestedRingFrames > maxFrames ||
    (requestedRingFrames & (requestedRingFrames - 1)) !== 0 ||
    requestedRingFrames % quantumFrames !== 0
  ) {
    return 0
  }
  return requestedRingFrames
}

/** Compute the bounded playback prefill watermark strictly below `capacityFrames`. */
export function computePrefillFrames(
  sampleRate: number,
  baseLatencySeconds: number,
  capacityFrames: number,
  quantumFrames = AUDIO_DEFAULT_QUANTUM_FRAMES,
): number {
  const maxPrefill = max(quantumFrames, capacityFrames - quantumFrames)
  const latencyQuanta =
    isFiniteNumber(baseLatencySeconds) && baseLatencySeconds > 0 && sampleRate > 0
      ? ceil((baseLatencySeconds * sampleRate) / quantumFrames)
      : AUDIO_LIMITS.minPrefillQuanta
  const targetQuanta = max(AUDIO_LIMITS.minPrefillQuanta, latencyQuanta)
  return min(maxPrefill, targetQuanta * quantumFrames)
}

/** Extract the 2-bit `AudioDrainState` from an atomic `DRAIN_STATE` word. */
export function drainStateOf(word: number): number {
  return word & AudioDrainState.STATE_MASK
}

/** Pack a 30-bit drain epoch and 2-bit state into one atomic `DRAIN_STATE` Int32 word. */
export function packDrainWord(epoch: number, state: AudioDrainState): number {
  return (epoch << AudioDrainState.EPOCH_SHIFT) | (state & AudioDrainState.STATE_MASK) | 0
}

/** Advance the drain epoch in `previousWord` by 1 and set its 2-bit state. */
export function nextDrainWord(previousWord: number, state: AudioDrainState): number {
  const nextEpoch = ((previousWord >>> AudioDrainState.EPOCH_SHIFT) + 1) & 0x3fff_ffff
  return packDrainWord(nextEpoch, state)
}

/** Monotone wrapping u32 guard ensuring playback `DROP` never rewinds `readFrame`. */
export function isForwardDropTarget(
  dropTargetFrame: number,
  readFrame: number,
  writeFrame: number,
): boolean {
  const distance = (dropTargetFrame - readFrame) >>> 0
  const unread = (writeFrame - readFrame) >>> 0
  return distance <= unread
}

const contextStateToCodeMap: Readonly<Record<AudioContextStateName, AudioContextStateCode>> =
  Object.freeze({
    [AudioContextStateName.UNINITIALIZED]: AudioContextStateCode.UNINITIALIZED,
    [AudioContextStateName.SUSPENDED]: AudioContextStateCode.SUSPENDED,
    [AudioContextStateName.RUNNING]: AudioContextStateCode.RUNNING,
    [AudioContextStateName.INTERRUPTED]: AudioContextStateCode.INTERRUPTED,
    [AudioContextStateName.CLOSED]: AudioContextStateCode.CLOSED,
  })

const contextCodeToStateMap: Readonly<Record<number, AudioContextStateName>> = Object.freeze({
  [AudioContextStateCode.UNINITIALIZED]: AudioContextStateName.UNINITIALIZED,
  [AudioContextStateCode.SUSPENDED]: AudioContextStateName.SUSPENDED,
  [AudioContextStateCode.RUNNING]: AudioContextStateName.RUNNING,
  [AudioContextStateCode.INTERRUPTED]: AudioContextStateName.INTERRUPTED,
  [AudioContextStateCode.CLOSED]: AudioContextStateName.CLOSED,
})

export function audioContextStateToCode(state: string): AudioContextStateCode {
  if (state in contextStateToCodeMap) {
    return contextStateToCodeMap[state as AudioContextStateName]
  }
  return AudioContextStateCode.CLOSED
}

export function audioContextCodeToState(code: number): AudioContextStateName {
  return contextCodeToStateMap[code] ?? AudioContextStateName.CLOSED
}
