import {
  AUDIO_ERRNO,
  AUDIO_HEADER_BYTES,
  AUDIO_HEADER_WORDS,
  AUDIO_LIMITS,
  AUDIO_SAMPLE_BYTES,
  AudioAtomicFlag,
  AudioAtomicValue,
  AudioContextStateCode,
  AudioDirection,
  AudioDrainState,
  AudioHeaderWord,
  AudioLockState,
  AudioOpenStatus,
  AudioRevocationCell,
  AudioSlotState,
  AudioWorkletSlotState,
  drainStateOf,
  nextDrainWord,
} from "./protocol.js"
import {
  atomicsAdd,
  atomicsCompareExchange,
  atomicsLoad,
  atomicsNotify,
  atomicsStore,
  atomicsWait,
  BigIntConstructor,
  Int32ArrayConstructor,
  mathMin,
  sharedArrayBufferByteLength,
  typedArrayCopy,
  typedArrayFill,
  Uint8ArrayConstructor,
} from "../../proc/intrinsics.js"

const UINT32_SHIFT = BigIntConstructor(32)
const NO_TERMINAL = 0
const NOT_REVOKED = 0
const LOCK_SPIN_ATTEMPTS = 64

export type SlotPinResult = { readonly ok: true } | { readonly ok: false; readonly errno: number }

/**
 * Initialize a freshly allocated fixed-length audio slot SAB on the page before handing it to
 * any guest Worker or AudioWorklet.
 */
export function initializeAudioSlotBuffer(
  buffer: SharedArrayBuffer,
  slotIndex: number,
  direction: AudioDirection,
  slotBytes: number,
  contextState: AudioContextStateCode,
): void {
  typedArrayFill(new Uint8ArrayConstructor(buffer, 0, AUDIO_HEADER_BYTES), 0)
  const header = new Int32ArrayConstructor(buffer, 0, AUDIO_HEADER_WORDS)
  atomicsStore(header, AudioHeaderWord.GENERATION, AudioAtomicValue.INITIAL_GENERATION)
  atomicsStore(header, AudioHeaderWord.SLOT_STATE, AudioSlotState.FREE)
  atomicsStore(header, AudioHeaderWord.OPEN_STATUS, AudioOpenStatus.PENDING)
  atomicsStore(header, AudioHeaderWord.CONTEXT_STATE, contextState)
  atomicsStore(header, AudioHeaderWord.DIRECTION, direction)
  atomicsStore(header, AudioHeaderWord.SLOT_BYTES, slotBytes)
  atomicsStore(header, AudioHeaderWord.SLOT_INDEX, slotIndex)
  atomicsStore(header, AudioHeaderWord.WORKLET_STATE, AudioWorkletSlotState.DETACHED)
  atomicsStore(header, AudioHeaderWord.DRAIN_STATE, AudioDrainState.IDLE)
}

/**
 * Wait-free SPSC PCM ring over a fixed-length SharedArrayBuffer using explicit `(buffer, offset, length)`
 * views and captured `proc/intrinsics` helpers only (zero `Float32Array` dependency in guest realms).
 */
export class AudioPcmRing {
  readonly header: Int32Array
  readonly pcmBytes: Uint8Array
  readonly slotBytes: number

  constructor(buffer: SharedArrayBuffer) {
    const totalBytes = sharedArrayBufferByteLength(buffer)
    if (totalBytes < AUDIO_HEADER_BYTES + AUDIO_LIMITS.minSlotBytes) {
      throw new RangeError("Audio slot buffer is smaller than header + minimum ring capacity")
    }
    this.slotBytes = totalBytes - AUDIO_HEADER_BYTES
    this.header = new Int32ArrayConstructor(buffer, 0, AUDIO_HEADER_WORDS)
    this.pcmBytes = new Uint8ArrayConstructor(buffer, AUDIO_HEADER_BYTES, this.slotBytes)
  }

  /** Monotone wrapping u32 available frame count (unread playback frames or captured frames). */
  availableFrames(): number {
    const capacity = atomicsLoad(this.header, AudioHeaderWord.CAPACITY_FRAMES) >>> 0
    if (capacity === 0) return 0
    const direction = atomicsLoad(this.header, AudioHeaderWord.DIRECTION)
    const guestIndex = atomicsLoad(this.header, AudioHeaderWord.GUEST_INDEX) >>> 0
    const workletIndex = atomicsLoad(this.header, AudioHeaderWord.WORKLET_INDEX) >>> 0
    const diff =
      direction === AudioDirection.PLAYBACK
        ? (guestIndex - workletIndex) >>> 0
        : (workletIndex - guestIndex) >>> 0
    return diff > capacity ? capacity : diff
  }

  /** Usable free frames (`0..capacityFrames`) with zero wasted sentinel slot. */
  freeFrames(): number {
    const capacity = atomicsLoad(this.header, AudioHeaderWord.CAPACITY_FRAMES) >>> 0
    if (capacity === 0) return 0
    return capacity - this.availableFrames()
  }

  /** Lock-free tear-free 64-bit `framesProcessed` counter written by the worklet. */
  framesProcessed(): bigint {
    for (;;) {
      const hiPost = atomicsLoad(this.header, AudioHeaderWord.FRAMES_PROCESSED_HI_POST) >>> 0
      const lo = atomicsLoad(this.header, AudioHeaderWord.FRAMES_PROCESSED_LO) >>> 0
      const hiPre = atomicsLoad(this.header, AudioHeaderWord.FRAMES_PROCESSED_HI_PRE) >>> 0
      if (hiPost === hiPre) {
        return (BigIntConstructor(hiPre) << UINT32_SHIFT) | BigIntConstructor(lo)
      }
    }
  }

  /** Acquire the strictly O(1) slot `guestLock` in a guest Worker, checking `live()` while contending. */
  lockGuest(live: () => void): void {
    for (;;) {
      for (let spin = 0; spin < LOCK_SPIN_ATTEMPTS; spin++) {
        if (
          atomicsCompareExchange(
            this.header,
            AudioHeaderWord.GUEST_LOCK,
            AudioLockState.FREE,
            AudioLockState.HELD,
          ) === AudioLockState.FREE
        ) {
          return
        }
      }
      live()
      atomicsWait(
        this.header,
        AudioHeaderWord.GUEST_LOCK,
        AudioLockState.HELD,
        AUDIO_LIMITS.waitSliceMs,
      )
      live()
    }
  }

  /** Release `guestLock` and wake any Worker or async page waiter. */
  unlockGuest(): void {
    atomicsStore(this.header, AudioHeaderWord.GUEST_LOCK, AudioLockState.FREE)
    atomicsNotify(this.header, AudioHeaderWord.GUEST_LOCK, 1)
  }

  /** Non-blocking copy exclusion lock for concurrent guest `write`/`read`/`DROP`. */
  tryLockIo(): boolean {
    return (
      atomicsCompareExchange(
        this.header,
        AudioHeaderWord.IO_LOCK,
        AudioLockState.FREE,
        AudioLockState.HELD,
      ) === AudioLockState.FREE
    )
  }

  /** Release non-blocking `ioLock`. */
  unlockIo(): void {
    atomicsStore(this.header, AudioHeaderWord.IO_LOCK, AudioLockState.FREE)
  }

  /**
   * Atomically verify `(slotState === OPEN && generation === expectedGeneration)` and increment
   * `inFlightGuestOps` under `guestLock`. Zero TOCTOU across threaded close and reuse.
   */
  pin(expectedGeneration: number, live: () => void): SlotPinResult {
    this.lockGuest(live)
    try {
      const generation = atomicsLoad(this.header, AudioHeaderWord.GENERATION)
      const state = atomicsLoad(this.header, AudioHeaderWord.SLOT_STATE)
      if (
        generation !== expectedGeneration ||
        state === AudioSlotState.FREE ||
        state === AudioSlotState.OPENING
      ) {
        return { ok: false, errno: AUDIO_ERRNO.BADF }
      }
      const terminal = this.terminalErrnoLocked(state)
      if (terminal !== NO_TERMINAL) return { ok: false, errno: terminal }
      atomicsAdd(this.header, AudioHeaderWord.IN_FLIGHT_GUEST_OPS, AudioAtomicValue.ONE)
      return { ok: true }
    } finally {
      this.unlockGuest()
    }
  }

  /** Decrement `inFlightGuestOps` and notify `closeWake` if a concurrent `close` is draining. */
  unpin(): void {
    const remaining =
      atomicsAdd(this.header, AudioHeaderWord.IN_FLIGHT_GUEST_OPS, AudioAtomicValue.MINUS_ONE) - 1
    if (
      remaining === 0 &&
      atomicsLoad(this.header, AudioHeaderWord.SLOT_STATE) === AudioSlotState.CLOSING
    ) {
      atomicsAdd(this.header, AudioHeaderWord.CLOSE_WAKE, AudioAtomicValue.ONE)
      atomicsNotify(this.header, AudioHeaderWord.CLOSE_WAKE)
    }
  }

  /** Check whether this slot is in a terminal state (closed, revoked, or processorerror). */
  terminalErrno(): number {
    const state = atomicsLoad(this.header, AudioHeaderWord.SLOT_STATE)
    return this.terminalErrnoLocked(state)
  }

  /**
   * The recorded errno is read last. The page records a mixer fault's errno before it closes the
   * context, so a guest that sees the closed context also sees why.
   */
  private terminalErrnoLocked(state: number): number {
    const revoked = atomicsLoad(this.header, AudioHeaderWord.SLOT_REVOKED)
    const contextState = atomicsLoad(this.header, AudioHeaderWord.CONTEXT_STATE)
    const recorded = atomicsLoad(this.header, AudioHeaderWord.TERMINAL_ERRNO)
    if (recorded < 0) return recorded
    if (
      state === AudioSlotState.CLOSING ||
      state === AudioSlotState.RETIRED ||
      revoked !== NOT_REVOKED ||
      contextState === AudioContextStateCode.CLOSED
    ) {
      return AUDIO_ERRNO.PIPE
    }
    return NO_TERMINAL
  }

  /**
   * Non-blocking bulk copy of interleaved little-endian `f32` PCM frames from `source` into the
   * playback ring. Returns frames written (`0..frames`), or `-EAGAIN` when full.
   */
  writePlaybackBytes(source: Uint8Array, frames: number): number {
    if (frames === 0) return 0
    const channels = atomicsLoad(this.header, AudioHeaderWord.CHANNELS) >>> 0
    const capacity = atomicsLoad(this.header, AudioHeaderWord.CAPACITY_FRAMES) >>> 0
    if (channels === 0 || capacity === 0) return AUDIO_ERRNO.INVAL
    const writeFrame = atomicsLoad(this.header, AudioHeaderWord.GUEST_INDEX) >>> 0
    const readFrame = atomicsLoad(this.header, AudioHeaderWord.WORKLET_INDEX) >>> 0
    const available = (writeFrame - readFrame) >>> 0
    const free = available >= capacity ? 0 : capacity - available
    if (free === 0) return AUDIO_ERRNO.AGAIN
    const toWrite = mathMin(frames, free)
    const bytesPerFrame = channels * AUDIO_SAMPLE_BYTES
    const mask = capacity - 1
    const startFrame = writeFrame & mask
    const firstFrames = mathMin(toWrite, capacity - startFrame)
    const firstBytes = firstFrames * bytesPerFrame
    typedArrayCopy(this.pcmBytes, startFrame * bytesPerFrame, source, 0, firstBytes)
    const secondFrames = toWrite - firstFrames
    if (secondFrames > 0) {
      const totalBytes = toWrite * bytesPerFrame
      typedArrayCopy(this.pcmBytes, 0, source, firstBytes, totalBytes)
    }
    const currentDrain = atomicsLoad(this.header, AudioHeaderWord.DRAIN_STATE)
    if (drainStateOf(currentDrain) !== AudioDrainState.IDLE) {
      atomicsStore(
        this.header,
        AudioHeaderWord.DRAIN_STATE,
        nextDrainWord(currentDrain, AudioDrainState.IDLE),
      )
    }
    atomicsStore(this.header, AudioHeaderWord.GUEST_INDEX, (writeFrame + toWrite) | 0)
    return toWrite
  }

  /**
   * Non-blocking bulk copy of interleaved little-endian `f32` PCM frames from the capture ring
   * into `destination`. Returns frames read (`0..frames`), or `-EAGAIN` when empty.
   */
  readCaptureBytes(destination: Uint8Array, frames: number): number {
    if (frames === 0) return 0
    const channels = atomicsLoad(this.header, AudioHeaderWord.CHANNELS) >>> 0
    const capacity = atomicsLoad(this.header, AudioHeaderWord.CAPACITY_FRAMES) >>> 0
    if (channels === 0 || capacity === 0) return AUDIO_ERRNO.INVAL
    const readFrame = atomicsLoad(this.header, AudioHeaderWord.GUEST_INDEX) >>> 0
    const writeFrame = atomicsLoad(this.header, AudioHeaderWord.WORKLET_INDEX) >>> 0
    const rawAvailable = (writeFrame - readFrame) >>> 0
    const available = rawAvailable > capacity ? capacity : rawAvailable
    if (available === 0) return AUDIO_ERRNO.AGAIN
    const toRead = mathMin(frames, available)
    const bytesPerFrame = channels * AUDIO_SAMPLE_BYTES
    const mask = capacity - 1
    const startFrame = readFrame & mask
    const firstFrames = mathMin(toRead, capacity - startFrame)
    const firstBytes = firstFrames * bytesPerFrame
    const firstOffset = startFrame * bytesPerFrame
    typedArrayCopy(destination, 0, this.pcmBytes, firstOffset, firstOffset + firstBytes)
    const secondFrames = toRead - firstFrames
    if (secondFrames > 0) {
      typedArrayCopy(destination, firstBytes, this.pcmBytes, 0, secondFrames * bytesPerFrame)
    }
    atomicsStore(this.header, AudioHeaderWord.GUEST_INDEX, (readFrame + toRead) | 0)
    return toRead
  }

  /**
   * Request a single-owner ring discard (`DROP`). On capture, advances guest `readFrame` to
   * `writeFrame` directly; on playback, publishes `(dropTargetFrame, dropSeq)` for the worklet's
   * monotonic forward-only check.
   */
  requestDrop(): void {
    const direction = atomicsLoad(this.header, AudioHeaderWord.DIRECTION)
    if (direction === AudioDirection.CAPTURE) {
      const writeFrame = atomicsLoad(this.header, AudioHeaderWord.WORKLET_INDEX)
      atomicsStore(this.header, AudioHeaderWord.GUEST_INDEX, writeFrame)
      return
    }
    const currentDrain = atomicsLoad(this.header, AudioHeaderWord.DRAIN_STATE)
    atomicsStore(
      this.header,
      AudioHeaderWord.DRAIN_STATE,
      nextDrainWord(currentDrain, AudioDrainState.IDLE),
    )
    const target = atomicsLoad(this.header, AudioHeaderWord.GUEST_INDEX)
    atomicsStore(this.header, AudioHeaderWord.DROP_TARGET_FRAME, target)
    atomicsAdd(this.header, AudioHeaderWord.DROP_SEQ, AudioAtomicValue.ONE)
  }

  /** Zero ring PCM bytes while the slot is unavailable and both guest and worklet have finished. */
  clearPcmBytes(): void {
    typedArrayFill(this.pcmBytes, 0)
  }

  /**
   * Reset O(1) ring indices, telemetry counters, drain state, and negotiated geometry while keeping
   * lifecycle words (`GENERATION`, `SLOT_STATE`, `OPEN_STATUS`) intact. Used after a failed attach
   * detaches so a reopened generation never observes stale worklet samples or counters.
   */
  resetRingCounters(): void {
    atomicsStore(this.header, AudioHeaderWord.GUEST_INDEX, AudioAtomicValue.ZERO)
    atomicsStore(this.header, AudioHeaderWord.IO_LOCK, AudioLockState.FREE)
    atomicsStore(this.header, AudioHeaderWord.IN_FLIGHT_GUEST_OPS, AudioAtomicValue.ZERO)
    atomicsStore(this.header, AudioHeaderWord.DRAIN_STATE, AudioDrainState.IDLE)
    atomicsStore(this.header, AudioHeaderWord.DROP_SEQ, AudioAtomicValue.ZERO)
    atomicsStore(this.header, AudioHeaderWord.DROP_TARGET_FRAME, AudioAtomicValue.ZERO)
    atomicsStore(this.header, AudioHeaderWord.WORKLET_INDEX, AudioAtomicValue.ZERO)
    atomicsStore(this.header, AudioHeaderWord.STARTED, AudioAtomicFlag.CLEAR)
    atomicsStore(this.header, AudioHeaderWord.WORKLET_STATE, AudioWorkletSlotState.DETACHED)
    atomicsStore(this.header, AudioHeaderWord.WORKLET_APPLIED_DROP_SEQ, AudioAtomicValue.ZERO)
    atomicsStore(this.header, AudioHeaderWord.FRAMES_PROCESSED_HI_PRE, AudioAtomicValue.ZERO)
    atomicsStore(this.header, AudioHeaderWord.FRAMES_PROCESSED_LO, AudioAtomicValue.ZERO)
    atomicsStore(this.header, AudioHeaderWord.FRAMES_PROCESSED_HI_POST, AudioAtomicValue.ZERO)
    atomicsStore(this.header, AudioHeaderWord.XRUNS, AudioAtomicValue.ZERO)
    atomicsStore(this.header, AudioHeaderWord.SAMPLE_RATE, AudioAtomicValue.ZERO)
    atomicsStore(this.header, AudioHeaderWord.CHANNELS, AudioAtomicValue.ZERO)
    atomicsStore(this.header, AudioHeaderWord.CAPACITY_FRAMES, AudioAtomicValue.ZERO)
    atomicsStore(this.header, AudioHeaderWord.QUANTUM_FRAMES, AudioAtomicValue.ZERO)
    atomicsStore(this.header, AudioHeaderWord.PREFILL_FRAMES, AudioAtomicValue.ZERO)
  }

  /**
   * Reset O(1) header counters during page-side slot reuse (caller holds `guestLock`). The
   * generation advances before the terminal words are cleared, so a guest reading without the lock
   * can tell whose words it read.
   */
  resetHeaderForReuse(nextGeneration: number, contextState: AudioContextStateCode): void {
    this.resetRingCounters()
    atomicsStore(this.header, AudioHeaderWord.GENERATION, nextGeneration)
    atomicsStore(this.header, AudioHeaderWord.OPEN_STATUS, AudioOpenStatus.PENDING)
    atomicsStore(this.header, AudioHeaderWord.CONTEXT_STATE, contextState)
    atomicsStore(this.header, AudioHeaderWord.TERMINAL_ERRNO, NO_TERMINAL)
    atomicsStore(this.header, AudioHeaderWord.SLOT_REVOKED, AudioRevocationCell.LIVE)
    atomicsStore(this.header, AudioHeaderWord.SLOT_STATE, AudioSlotState.FREE)
  }
}
