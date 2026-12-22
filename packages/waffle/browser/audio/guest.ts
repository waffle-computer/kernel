import { WasmImportModule } from "../../memory/wasm-format.js"
import { isProcessError, ProcessError } from "../../core/control/errors.js"
import { EBADF } from "../../core/control/errno.js"
import {
  atomicsAdd,
  atomicsCompareExchange,
  atomicsLoad,
  atomicsNotify,
  atomicsStore,
  atomicsWait,
  dataViewGetUint32,
  dataViewSetBigUint64,
  dataViewSetUint32,
  Int32ArrayConstructor,
  mathMin,
  NumberConstructor,
  numberIsInteger,
  objectCreate,
  performanceNow,
  reflectApply,
  rethrowStackExhaustion,
} from "../../proc/intrinsics.js"
import { guestOutput, guestSpan } from "../display/guest.js"
import {
  AUDIO_ERRNO,
  AUDIO_LIMITS,
  AUDIO_MAX_CHANNELS,
  AUDIO_MIN_CHANNELS,
  AUDIO_REVOCATION_WORDS,
  AUDIO_SAMPLE_BYTES,
  AudioAtomicFlag,
  AudioAtomicValue,
  AudioContextStateCode,
  AudioControlOp,
  AudioDirection,
  AudioDrainState,
  AudioGuestMessageType,
  AudioHeaderWord,
  AudioOpenDescLayout,
  AudioOpenFlag,
  AudioOpenOutLayout,
  AudioOpenStatus,
  AudioRevocationCell,
  AudioSlotState,
  AudioStatusFlag,
  AudioStatusOutLayout,
  AudioWaitFlag,
  AudioWorkletSlotState,
  drainStateOf,
  nextDrainWord,
  packAudioStreamId,
  unpackAudioStreamId,
  type AudioConnection,
} from "./protocol.js"
import { AudioPcmRing } from "./ring.js"

const VALID_WAIT_FLAGS_MASK = AudioWaitFlag.WAIT_FOR_RESUME | AudioWaitFlag.WAIT_DRAINED
const VALID_OPEN_FLAGS_MASK = AudioOpenFlag.EXACT_RATE
const MAX_UINT32 = 0xffff_ffff
const NS_PER_MS = 1_000_000
const ZERO_NS = 0n
/** Internal sentinel returned by `open`/`wait` so `signalDispatcher` runs outside errno try/catch. */
const SIGNAL_DISPATCH_NEEDED = 1

/** Optional guest signal hooks mirroring `browser/worker/process-bindings.ts`. */
export interface AudioGuestSignals {
  readonly interruptPending?: () => boolean
  readonly signalDispatcher?: () => void
}

/** The audio half of one guest image. */
export interface AudioGuest {
  readonly imports: WebAssembly.Imports
  /** Close only this sibling Worker's local port without terminating shared process slots. */
  detach(): void
  /** Close every live stream opened on this grant and close the local port. */
  dispose(): void
}

interface GuestAudioSlot {
  readonly slotIndex: number
  readonly direction: AudioDirection
  readonly ring: AudioPcmRing
  readonly header: Int32Array
  /** The generation whose open this thread cancelled last. Other threads cannot see it. */
  cancelledGeneration: number | undefined
}

interface AudioGuestRegistry {
  open(descPtr: number, outPtr: number): number
  write(id: number, pcmPtr: number, frames: number): number
  read(id: number, pcmPtr: number, frames: number): number
  wait(id: number, minFrames: number, timeoutNs: bigint, flags: number): number
  status(id: number, outPtr: number): number
  control(id: number, op: number, arg: number): number
  close(id: number): number
  dispose(): void
}

interface ActiveGuestContext {
  readonly slots: readonly GuestAudioSlot[]
  readonly revocation: Int32Array
  readonly memory: () => WebAssembly.Memory
  readonly live: () => void
  readonly signals: AudioGuestSignals
  readonly send: (message: unknown) => void
}

function isRevoked(revocation: Int32Array): boolean {
  return atomicsLoad(revocation, AudioRevocationCell.FLAG) !== AudioRevocationCell.LIVE
}

function isMixerFaulted(revocation: Int32Array): boolean {
  return atomicsLoad(revocation, AudioRevocationCell.MIXER_FAULT) !== AudioRevocationCell.LIVE
}

function bumpWake(header: Int32Array): void {
  atomicsAdd(header, AudioHeaderWord.WAKE, AudioAtomicValue.ONE)
  atomicsNotify(header, AudioHeaderWord.WAKE)
}

function releaseFailedOpenClaim(
  ring: AudioPcmRing,
  expectedGeneration: number,
  live: () => void,
): void {
  ring.lockGuest(live)
  try {
    const gen = atomicsLoad(ring.header, AudioHeaderWord.GENERATION)
    const state = atomicsLoad(ring.header, AudioHeaderWord.SLOT_STATE)
    if (gen !== expectedGeneration || state !== AudioSlotState.OPENING) return
    atomicsStore(ring.header, AudioHeaderWord.OPEN_STATUS, AudioOpenStatus.PENDING)
    if (gen >= AUDIO_LIMITS.maxGeneration) {
      atomicsStore(ring.header, AudioHeaderWord.SLOT_STATE, AudioSlotState.RETIRED)
      return
    }
    atomicsStore(ring.header, AudioHeaderWord.GENERATION, gen + 1)
    atomicsStore(ring.header, AudioHeaderWord.SLOT_STATE, AudioSlotState.FREE)
  } finally {
    ring.unlockGuest()
  }
}

function claimFreeSlot(
  slots: readonly GuestAudioSlot[],
  revocation: Int32Array,
  direction: AudioDirection,
  live: () => void,
):
  | { readonly ok: true; readonly slot: GuestAudioSlot; readonly generation: number }
  | { readonly ok: false; readonly errno: number } {
  let hasDirection = false
  for (let idx = 0; idx < slots.length; idx++) {
    const slot = slots[idx]!
    if (slot.direction !== direction) continue
    hasDirection = true
    slot.ring.lockGuest(live)
    try {
      if (
        isMixerFaulted(revocation) ||
        atomicsLoad(slot.header, AudioHeaderWord.WORKLET_STATE) === AudioWorkletSlotState.FAULTED ||
        atomicsLoad(slot.header, AudioHeaderWord.TERMINAL_ERRNO) === AUDIO_ERRNO.IO
      ) {
        return { ok: false, errno: AUDIO_ERRNO.IO }
      }
      const state = atomicsLoad(slot.header, AudioHeaderWord.SLOT_STATE)
      if (state !== AudioSlotState.FREE) continue
      const generation = atomicsLoad(slot.header, AudioHeaderWord.GENERATION)
      if (generation < 1 || generation > AUDIO_LIMITS.maxGeneration) {
        atomicsStore(slot.header, AudioHeaderWord.SLOT_STATE, AudioSlotState.RETIRED)
        continue
      }
      atomicsStore(slot.header, AudioHeaderWord.OPEN_STATUS, AudioOpenStatus.PENDING)
      atomicsStore(slot.header, AudioHeaderWord.SLOT_STATE, AudioSlotState.OPENING)
      return { ok: true, slot, generation }
    } finally {
      slot.ring.unlockGuest()
    }
  }
  return { ok: false, errno: hasDirection ? AUDIO_ERRNO.MFILE : AUDIO_ERRNO.ACCES }
}

function postControlMessage(
  send: (message: unknown) => void,
  type: typeof AudioGuestMessageType.CANCEL_OPEN | typeof AudioGuestMessageType.CLOSE,
  slotIndex: number,
  generation: number,
): boolean {
  try {
    send({
      __proto__: null,
      type,
      slotIndex,
      generation,
    })
    return true
  } catch (error) {
    rethrowStackExhaustion(error)
    return false
  }
}

/**
 * Atomically claim cancellation of an interrupted `open()` under `guestLock`.
 * Handles both `OPENING` (not yet published) and `OPEN` (page published READY concurrently)
 * by transitioning to `CLOSING` and notifying the page through the idempotent close/cancel path.
 */
function cancelPendingOpen(
  slot: GuestAudioSlot,
  expectedGeneration: number,
  live: () => void,
  send: (message: unknown) => void,
): void {
  let messageType:
    | typeof AudioGuestMessageType.CANCEL_OPEN
    | typeof AudioGuestMessageType.CLOSE
    | undefined
  slot.ring.lockGuest(live)
  try {
    const gen = atomicsLoad(slot.header, AudioHeaderWord.GENERATION)
    const state = atomicsLoad(slot.header, AudioHeaderWord.SLOT_STATE)
    if (gen !== expectedGeneration) return
    if (state === AudioSlotState.OPENING) {
      atomicsStore(slot.header, AudioHeaderWord.SLOT_STATE, AudioSlotState.CLOSING)
      atomicsCompareExchange(
        slot.header,
        AudioHeaderWord.OPEN_STATUS,
        AudioOpenStatus.PENDING,
        AUDIO_ERRNO.INTR,
      )
      atomicsCompareExchange(
        slot.header,
        AudioHeaderWord.TERMINAL_ERRNO,
        AudioAtomicValue.ZERO,
        AUDIO_ERRNO.PIPE,
      )
      bumpWake(slot.header)
      messageType = AudioGuestMessageType.CANCEL_OPEN
    } else if (state === AudioSlotState.OPEN) {
      atomicsStore(slot.header, AudioHeaderWord.SLOT_STATE, AudioSlotState.CLOSING)
      atomicsCompareExchange(
        slot.header,
        AudioHeaderWord.TERMINAL_ERRNO,
        AudioAtomicValue.ZERO,
        AUDIO_ERRNO.PIPE,
      )
      bumpWake(slot.header)
      messageType = AudioGuestMessageType.CLOSE
    }
  } finally {
    slot.ring.unlockGuest()
  }
  if (!messageType) return
  if (!postControlMessage(send, messageType, slot.slotIndex, expectedGeneration)) return
  slot.cancelledGeneration = expectedGeneration
}

function isOwnCancellationPending(slot: GuestAudioSlot): boolean {
  return (
    atomicsLoad(slot.header, AudioHeaderWord.SLOT_STATE) === AudioSlotState.CLOSING &&
    atomicsLoad(slot.header, AudioHeaderWord.GENERATION) === slot.cancelledGeneration
  )
}

/**
 * Wait until the page has recycled or retired every slot whose open this thread cancelled. Until
 * then the slot is not free and its stream can still count against the runtime limit, so a retry
 * would be refused because of the caller's own cancelled attempt.
 */
function awaitOwnCancellations(context: ActiveGuestContext, direction: AudioDirection): number {
  const { slots, revocation, live, signals } = context
  for (let idx = 0; idx < slots.length; idx++) {
    const slot = slots[idx]!
    if (slot.direction !== direction) continue
    for (;;) {
      const seenWake = atomicsLoad(slot.header, AudioHeaderWord.WAKE)
      if (!isOwnCancellationPending(slot)) break
      live()
      if (isRevoked(revocation)) return AUDIO_ERRNO.PIPE
      if (isMixerFaulted(revocation)) return AUDIO_ERRNO.IO
      if (signals.interruptPending?.()) return SIGNAL_DISPATCH_NEEDED
      atomicsWait(slot.header, AudioHeaderWord.WAKE, seenWake, AUDIO_LIMITS.waitSliceMs)
    }
  }
  return AUDIO_ERRNO.OK
}

/**
 * Whether the stream has ended, without `guestLock`. Another thread can close it and the page can
 * reuse its slot at any time. The page records why a stream ended before it reuses the slot, and
 * advances the generation before it clears that. So this reads the generation last, and a caller
 * calls this after it samples any other header word: `OK` means the samples are this stream's.
 */
function checkWaitTerminal(
  slot: GuestAudioSlot,
  expectedGeneration: number,
  revocation: Int32Array,
): number {
  const revoked = isRevoked(revocation)
  const errno = slot.ring.terminalErrno()
  const generation = atomicsLoad(slot.header, AudioHeaderWord.GENERATION)
  if (generation !== expectedGeneration) return AUDIO_ERRNO.PIPE
  if (errno !== AUDIO_ERRNO.OK) return errno
  return revoked ? AUDIO_ERRNO.PIPE : AUDIO_ERRNO.OK
}

function validateWaitThreshold(slot: GuestAudioSlot, minFrames: number, flags: number): number {
  const header = slot.header
  const capacity = atomicsLoad(header, AudioHeaderWord.CAPACITY_FRAMES) >>> 0
  const quantum = atomicsLoad(header, AudioHeaderWord.QUANTUM_FRAMES) >>> 0
  if (capacity === 0 || quantum === 0 || capacity < quantum * AUDIO_LIMITS.minCapacityQuanta) {
    return AUDIO_ERRNO.INVAL
  }
  const waitDrained = (flags & AudioWaitFlag.WAIT_DRAINED) !== 0
  const drainState = drainStateOf(atomicsLoad(header, AudioHeaderWord.DRAIN_STATE))
  if (waitDrained) {
    if (slot.direction !== AudioDirection.PLAYBACK || minFrames !== 0) return AUDIO_ERRNO.INVAL
    if (drainState !== AudioDrainState.DRAINING && drainState !== AudioDrainState.DRAINED) {
      return AUDIO_ERRNO.INVAL
    }
    return AUDIO_ERRNO.OK
  }
  const maxReachable = capacity - quantum
  if (minFrames < 1 || minFrames > maxReachable) return AUDIO_ERRNO.INVAL
  if (slot.direction === AudioDirection.PLAYBACK) {
    const started = atomicsLoad(header, AudioHeaderWord.STARTED)
    const prefill = atomicsLoad(header, AudioHeaderWord.PREFILL_FRAMES) >>> 0
    if (
      started === AudioAtomicFlag.CLEAR &&
      drainState !== AudioDrainState.DRAINING &&
      minFrames > capacity - prefill
    ) {
      return AUDIO_ERRNO.INVAL
    }
  }
  return AUDIO_ERRNO.OK
}

function isWaitSatisfied(slot: GuestAudioSlot, minFrames: number, flags: number): boolean {
  if ((flags & AudioWaitFlag.WAIT_DRAINED) !== 0) {
    return (
      drainStateOf(atomicsLoad(slot.header, AudioHeaderWord.DRAIN_STATE)) ===
        AudioDrainState.DRAINED && slot.ring.availableFrames() === 0
    )
  }
  if (slot.direction === AudioDirection.PLAYBACK) {
    return slot.ring.freeFrames() >= minFrames
  }
  return slot.ring.availableFrames() >= minFrames
}

function createAbsentRegistry(memory: () => WebAssembly.Memory): AudioGuestRegistry {
  return {
    open(descPtr: number, outPtr: number): number {
      guestOutput(memory, descPtr, AudioOpenDescLayout.BYTE_LENGTH)
      guestOutput(memory, outPtr, AudioOpenOutLayout.BYTE_LENGTH)
      return AUDIO_ERRNO.NODEV
    },
    write(_id: number, pcmPtr: number, frames: number): number {
      if (!numberIsInteger(frames) || frames < 0) return AUDIO_ERRNO.INVAL
      if (frames > 0) guestSpan(memory, pcmPtr, 0)
      return AUDIO_ERRNO.BADF
    },
    read(_id: number, pcmPtr: number, frames: number): number {
      if (!numberIsInteger(frames) || frames < 0) return AUDIO_ERRNO.INVAL
      if (frames > 0) guestSpan(memory, pcmPtr, 0)
      return AUDIO_ERRNO.BADF
    },
    wait(): number {
      return AUDIO_ERRNO.BADF
    },
    status(_id: number, outPtr: number): number {
      guestOutput(memory, outPtr, AudioStatusOutLayout.BYTE_LENGTH)
      return AUDIO_ERRNO.BADF
    },
    control(): number {
      return AUDIO_ERRNO.BADF
    },
    close(): number {
      return AUDIO_ERRNO.BADF
    },
    dispose(): void {},
  }
}

function createActiveRegistry(context: ActiveGuestContext): AudioGuestRegistry {
  const { slots, revocation, memory, live, signals, send } = context

  const resolveSlot = (
    id: number,
  ): { readonly slot: GuestAudioSlot; readonly generation: number } | undefined => {
    const unpacked = unpackAudioStreamId(id)
    if (!unpacked || unpacked.slotIndex >= slots.length) return undefined
    const slot = slots[unpacked.slotIndex]
    if (!slot) return undefined
    return { slot, generation: unpacked.generation }
  }

  const open = (descPtr: number, outPtr: number): number => {
    const desc = guestOutput(memory, descPtr, AudioOpenDescLayout.BYTE_LENGTH)
    const out = guestOutput(memory, outPtr, AudioOpenOutLayout.BYTE_LENGTH)
    if (isRevoked(revocation)) return AUDIO_ERRNO.PIPE
    if (isMixerFaulted(revocation)) return AUDIO_ERRNO.IO

    const direction = dataViewGetUint32(desc, AudioOpenDescLayout.DIRECTION, true)
    const channels = dataViewGetUint32(desc, AudioOpenDescLayout.CHANNELS, true)
    const sampleRate = dataViewGetUint32(desc, AudioOpenDescLayout.SAMPLE_RATE, true)
    const ringFrames = dataViewGetUint32(desc, AudioOpenDescLayout.RING_FRAMES, true)
    const flags = dataViewGetUint32(desc, AudioOpenDescLayout.FLAGS, true)

    if (
      (direction !== AudioDirection.PLAYBACK && direction !== AudioDirection.CAPTURE) ||
      channels < AUDIO_MIN_CHANNELS ||
      channels > AUDIO_MAX_CHANNELS ||
      (flags & ~VALID_OPEN_FLAGS_MASK) !== 0
    ) {
      return AUDIO_ERRNO.INVAL
    }

    const settled = awaitOwnCancellations(context, direction)
    if (settled !== AUDIO_ERRNO.OK) return settled

    const claimed = claimFreeSlot(slots, revocation, direction, live)
    if (!claimed.ok) return claimed.errno
    const { slot, generation } = claimed

    if (isRevoked(revocation)) {
      releaseFailedOpenClaim(slot.ring, generation, live)
      return AUDIO_ERRNO.PIPE
    }
    if (isMixerFaulted(revocation)) {
      releaseFailedOpenClaim(slot.ring, generation, live)
      return AUDIO_ERRNO.IO
    }

    try {
      send({
        __proto__: null,
        type: AudioGuestMessageType.OPEN,
        slotIndex: slot.slotIndex,
        generation,
        direction,
        channels,
        sampleRate,
        ringFrames,
        flags,
      })
    } catch (error) {
      rethrowStackExhaustion(error)
      releaseFailedOpenClaim(slot.ring, generation, live)
      return AUDIO_ERRNO.PIPE
    }

    while (atomicsLoad(slot.header, AudioHeaderWord.OPEN_STATUS) === AudioOpenStatus.PENDING) {
      live()
      if (isRevoked(revocation)) return AUDIO_ERRNO.PIPE
      if (isMixerFaulted(revocation)) return AUDIO_ERRNO.IO
      if (signals.interruptPending?.()) {
        cancelPendingOpen(slot, generation, live, send)
        return SIGNAL_DISPATCH_NEEDED
      }
      atomicsWait(
        slot.header,
        AudioHeaderWord.OPEN_STATUS,
        AudioOpenStatus.PENDING,
        AUDIO_LIMITS.waitSliceMs,
      )
    }

    live()
    const status = atomicsLoad(slot.header, AudioHeaderWord.OPEN_STATUS)
    if (status < 0) {
      if (!isMixerFaulted(revocation)) {
        releaseFailedOpenClaim(slot.ring, generation, live)
      }
      return status
    }

    const streamId = packAudioStreamId(slot.slotIndex, generation)
    dataViewSetUint32(out, AudioOpenOutLayout.STREAM_ID, streamId, true)
    dataViewSetUint32(
      out,
      AudioOpenOutLayout.SAMPLE_RATE,
      atomicsLoad(slot.header, AudioHeaderWord.SAMPLE_RATE) >>> 0,
      true,
    )
    dataViewSetUint32(
      out,
      AudioOpenOutLayout.CHANNELS,
      atomicsLoad(slot.header, AudioHeaderWord.CHANNELS) >>> 0,
      true,
    )
    dataViewSetUint32(
      out,
      AudioOpenOutLayout.QUANTUM_FRAMES,
      atomicsLoad(slot.header, AudioHeaderWord.QUANTUM_FRAMES) >>> 0,
      true,
    )
    dataViewSetUint32(
      out,
      AudioOpenOutLayout.PREFILL_FRAMES,
      atomicsLoad(slot.header, AudioHeaderWord.PREFILL_FRAMES) >>> 0,
      true,
    )
    dataViewSetUint32(
      out,
      AudioOpenOutLayout.CAPACITY_FRAMES,
      atomicsLoad(slot.header, AudioHeaderWord.CAPACITY_FRAMES) >>> 0,
      true,
    )
    return AUDIO_ERRNO.OK
  }

  const transfer = (
    id: number,
    pcmPtr: number,
    frames: number,
    expectedDirection: AudioDirection,
  ): number => {
    if (!numberIsInteger(frames) || frames < 0) return AUDIO_ERRNO.INVAL
    const resolved = resolveSlot(id)
    if (!resolved || resolved.slot.direction !== expectedDirection) return AUDIO_ERRNO.BADF
    if (isRevoked(revocation)) return AUDIO_ERRNO.PIPE
    const pin = resolved.slot.ring.pin(resolved.generation, live)
    if (!pin.ok) return pin.errno
    try {
      const channels = atomicsLoad(resolved.slot.header, AudioHeaderWord.CHANNELS) >>> 0
      const byteLength = frames * channels * AUDIO_SAMPLE_BYTES
      if (byteLength > MAX_UINT32) return AUDIO_ERRNO.INVAL
      const span = guestSpan(memory, pcmPtr, byteLength)
      if (!resolved.slot.ring.tryLockIo()) return AUDIO_ERRNO.BUSY
      try {
        return expectedDirection === AudioDirection.PLAYBACK
          ? resolved.slot.ring.writePlaybackBytes(span, frames)
          : resolved.slot.ring.readCaptureBytes(span, frames)
      } finally {
        resolved.slot.ring.unlockIo()
      }
    } finally {
      resolved.slot.ring.unpin()
    }
  }

  const wait = (id: number, minFrames: number, timeoutNs: bigint, flags: number): number => {
    if (!numberIsInteger(minFrames) || minFrames < 0) return AUDIO_ERRNO.INVAL
    if (!numberIsInteger(flags) || (flags & ~VALID_WAIT_FLAGS_MASK) !== 0) return AUDIO_ERRNO.INVAL
    const resolved = resolveSlot(id)
    if (!resolved) return AUDIO_ERRNO.BADF
    const { slot, generation } = resolved

    const currentGen = atomicsLoad(slot.header, AudioHeaderWord.GENERATION)
    const currentState = atomicsLoad(slot.header, AudioHeaderWord.SLOT_STATE)
    if (
      currentGen !== generation ||
      currentState === AudioSlotState.FREE ||
      currentState === AudioSlotState.OPENING
    ) {
      return AUDIO_ERRNO.BADF
    }

    const thresholdError = validateWaitThreshold(slot, minFrames, flags)
    const initialTerminal = checkWaitTerminal(slot, generation, revocation)
    if (initialTerminal !== AUDIO_ERRNO.OK) return initialTerminal
    if (thresholdError !== AUDIO_ERRNO.OK) return thresholdError

    const waitForResume = (flags & AudioWaitFlag.WAIT_FOR_RESUME) !== 0
    const deadline =
      timeoutNs < ZERO_NS ? Infinity : performanceNow() + NumberConstructor(timeoutNs) / NS_PER_MS

    for (;;) {
      live()
      if (signals.interruptPending?.()) {
        return SIGNAL_DISPATCH_NEEDED
      }
      // Before every check, so a change that lands after its check ends the sleep below at once.
      const seenWake = atomicsLoad(slot.header, AudioHeaderWord.WAKE)
      const satisfied = isWaitSatisfied(slot, minFrames, flags)
      const ctxState = atomicsLoad(slot.header, AudioHeaderWord.CONTEXT_STATE)
      const terminal = checkWaitTerminal(slot, generation, revocation)
      if (terminal !== AUDIO_ERRNO.OK) return terminal
      if (satisfied) return AUDIO_ERRNO.OK
      if (
        !waitForResume &&
        (ctxState === AudioContextStateCode.SUSPENDED ||
          ctxState === AudioContextStateCode.INTERRUPTED)
      ) {
        return AUDIO_ERRNO.AGAIN
      }

      const remaining = deadline - performanceNow()
      if (remaining <= 0) return AUDIO_ERRNO.TIMEDOUT
      atomicsWait(
        slot.header,
        AudioHeaderWord.WAKE,
        seenWake,
        mathMin(AUDIO_LIMITS.waitSliceMs, remaining),
      )
    }
  }

  const status = (id: number, outPtr: number): number => {
    const out = guestOutput(memory, outPtr, AudioStatusOutLayout.BYTE_LENGTH)
    const resolved = resolveSlot(id)
    if (!resolved) return AUDIO_ERRNO.BADF
    const { slot, generation } = resolved
    const currentGen = atomicsLoad(slot.header, AudioHeaderWord.GENERATION)
    const currentState = atomicsLoad(slot.header, AudioHeaderWord.SLOT_STATE)
    if (
      currentGen !== generation ||
      currentState === AudioSlotState.FREE ||
      currentState === AudioSlotState.OPENING
    ) {
      return AUDIO_ERRNO.BADF
    }

    const ctxState = atomicsLoad(slot.header, AudioHeaderWord.CONTEXT_STATE) >>> 0
    const available = slot.ring.availableFrames()
    const free = slot.ring.freeFrames()
    const xruns = atomicsLoad(slot.header, AudioHeaderWord.XRUNS) >>> 0
    const outputLatencyUs = atomicsLoad(slot.header, AudioHeaderWord.OUTPUT_LATENCY_US) >>> 0
    const framesProcessed = slot.ring.framesProcessed()

    let statusFlags = AudioStatusFlag.NONE
    if (
      drainStateOf(atomicsLoad(slot.header, AudioHeaderWord.DRAIN_STATE)) ===
      AudioDrainState.DRAINED
    ) {
      statusFlags |= AudioStatusFlag.DRAINED
    }
    if (atomicsLoad(slot.header, AudioHeaderWord.STARTED) !== AudioAtomicFlag.CLEAR) {
      statusFlags |= AudioStatusFlag.STARTED
    }
    if (checkWaitTerminal(slot, generation, revocation) !== AUDIO_ERRNO.OK) {
      statusFlags |= AudioStatusFlag.TERMINAL
    }

    dataViewSetUint32(out, AudioStatusOutLayout.CONTEXT_STATE, ctxState, true)
    dataViewSetUint32(out, AudioStatusOutLayout.AVAILABLE_FRAMES, available, true)
    dataViewSetUint32(out, AudioStatusOutLayout.FREE_FRAMES, free, true)
    dataViewSetUint32(out, AudioStatusOutLayout.XRUNS, xruns, true)
    dataViewSetUint32(out, AudioStatusOutLayout.OUTPUT_LATENCY_US, outputLatencyUs, true)
    dataViewSetUint32(out, AudioStatusOutLayout.FLAGS, statusFlags, true)
    dataViewSetBigUint64(out, AudioStatusOutLayout.FRAMES_PROCESSED, framesProcessed, true)
    return AUDIO_ERRNO.OK
  }

  const control = (id: number, op: number, arg: number): number => {
    if (arg !== 0) return AUDIO_ERRNO.INVAL
    if (op !== AudioControlOp.FLUSH_DRAIN && op !== AudioControlOp.DROP) return AUDIO_ERRNO.INVAL
    const resolved = resolveSlot(id)
    if (!resolved) return AUDIO_ERRNO.BADF
    if (isRevoked(revocation)) return AUDIO_ERRNO.PIPE
    const pin = resolved.slot.ring.pin(resolved.generation, live)
    if (!pin.ok) return pin.errno
    try {
      if (
        op === AudioControlOp.FLUSH_DRAIN &&
        resolved.slot.direction !== AudioDirection.PLAYBACK
      ) {
        return AUDIO_ERRNO.INVAL
      }
      if (!resolved.slot.ring.tryLockIo()) return AUDIO_ERRNO.BUSY
      try {
        if (op === AudioControlOp.FLUSH_DRAIN) {
          const currentDrain = atomicsLoad(resolved.slot.header, AudioHeaderWord.DRAIN_STATE)
          atomicsStore(
            resolved.slot.header,
            AudioHeaderWord.DRAIN_STATE,
            nextDrainWord(currentDrain, AudioDrainState.DRAINING),
          )
        } else {
          resolved.slot.ring.requestDrop()
        }
        return AUDIO_ERRNO.OK
      } finally {
        resolved.slot.ring.unlockIo()
      }
    } finally {
      resolved.slot.ring.unpin()
    }
  }

  const closeSlot = (
    slot: GuestAudioSlot,
    expectedGeneration: number,
    ignoreSendError: boolean,
  ): number => {
    let shouldSend = false
    slot.ring.lockGuest(live)
    try {
      const gen = atomicsLoad(slot.header, AudioHeaderWord.GENERATION)
      const state = atomicsLoad(slot.header, AudioHeaderWord.SLOT_STATE)
      if (
        gen !== expectedGeneration ||
        state === AudioSlotState.FREE ||
        state === AudioSlotState.OPENING
      ) {
        return AUDIO_ERRNO.BADF
      }
      if (state === AudioSlotState.CLOSING || state === AudioSlotState.RETIRED) {
        return AUDIO_ERRNO.OK
      }
      atomicsStore(slot.header, AudioHeaderWord.SLOT_STATE, AudioSlotState.CLOSING)
      atomicsCompareExchange(
        slot.header,
        AudioHeaderWord.TERMINAL_ERRNO,
        AudioAtomicValue.ZERO,
        AUDIO_ERRNO.PIPE,
      )
      bumpWake(slot.header)
      shouldSend = true
    } finally {
      slot.ring.unlockGuest()
    }
    if (!shouldSend) return AUDIO_ERRNO.OK
    try {
      send({
        __proto__: null,
        type: AudioGuestMessageType.CLOSE,
        slotIndex: slot.slotIndex,
        generation: expectedGeneration,
      })
    } catch (error) {
      rethrowStackExhaustion(error)
      if (!ignoreSendError) throw error
    }
    return AUDIO_ERRNO.OK
  }

  const close = (id: number): number => {
    const resolved = resolveSlot(id)
    if (!resolved) return AUDIO_ERRNO.BADF
    return closeSlot(resolved.slot, resolved.generation, false)
  }

  const dispose = (): void => {
    for (let idx = 0; idx < slots.length; idx++) {
      const slot = slots[idx]!
      const state = atomicsLoad(slot.header, AudioHeaderWord.SLOT_STATE)
      const gen = atomicsLoad(slot.header, AudioHeaderWord.GENERATION)
      if (state === AudioSlotState.OPEN) {
        try {
          closeSlot(slot, gen, true)
        } catch (error) {
          rethrowStackExhaustion(error)
          // Other close failures do not prevent closing the remaining slots.
        }
      } else if (state === AudioSlotState.OPENING) {
        cancelPendingOpen(slot, gen, live, send)
      }
    }
  }

  return {
    open,
    write: (id, pcmPtr, frames) => transfer(id, pcmPtr, frames, AudioDirection.PLAYBACK),
    read: (id, pcmPtr, frames) => transfer(id, pcmPtr, frames, AudioDirection.CAPTURE),
    wait,
    status,
    control,
    close,
    dispose,
  }
}

function createAudioImports(
  registry: AudioGuestRegistry,
  live: () => void,
  signalDispatcher?: () => void,
): WebAssembly.ModuleImports {
  const invoke = (operation: () => number): number => {
    live()
    try {
      return operation()
    } catch (error) {
      rethrowStackExhaustion(error)
      live()
      return isProcessError(error) ? -error.errno : AUDIO_ERRNO.INVAL
    }
  }

  const invokeInterruptible = (operation: () => number): number => {
    const result = invoke(operation)
    if (result === SIGNAL_DISPATCH_NEEDED) {
      signalDispatcher?.()
      return AUDIO_ERRNO.INTR
    }
    return result
  }

  const table: WebAssembly.ModuleImports = objectCreate(null)
  table.open = (descPtr: number, outPtr: number) =>
    invokeInterruptible(() => registry.open(descPtr, outPtr))
  table.write = (id: number, pcmPtr: number, frames: number) =>
    invoke(() => registry.write(id, pcmPtr, frames))
  table.read = (id: number, pcmPtr: number, frames: number) =>
    invoke(() => registry.read(id, pcmPtr, frames))
  table.wait = (id: number, minFrames: number, timeoutNs: bigint, flags: number) =>
    invokeInterruptible(() => registry.wait(id, minFrames, timeoutNs, flags))
  table.status = (id: number, outPtr: number) => invoke(() => registry.status(id, outPtr))
  table.control = (id: number, op: number, arg: number) =>
    invoke(() => registry.control(id, op, arg))
  table.close = (id: number) => invoke(() => registry.close(id))
  return table
}

/** `runtime_audio` imports for an image without an audio grant: `open` returns `-ENODEV`, others `-EBADF`. */
export function createAbsentAudioGuest(
  memory: () => WebAssembly.Memory,
  live: () => void,
): AudioGuest {
  const imports: WebAssembly.Imports = objectCreate(null)
  imports[WasmImportModule.RuntimeAudio] = createAudioImports(createAbsentRegistry(memory), live)
  return {
    imports,
    detach() {},
    dispose() {},
  }
}

/**
 * Capture port methods and build `runtime_audio` imports at Worker bootstrap before any guest
 * JavaScript runs. Every thread Worker of a process reads the shared slot headers directly.
 */
export function createAudioGuest(
  connection: AudioConnection,
  memory: () => WebAssembly.Memory,
  live: () => void,
  signals: AudioGuestSignals = {},
): AudioGuest {
  const port = connection.port
  const sendMethod = port.postMessage
  const closeMethod = port.close
  const send = (message: unknown): void => {
    reflectApply(sendMethod, port, [message])
  }
  const revocation = new Int32ArrayConstructor(connection.revocation, 0, AUDIO_REVOCATION_WORDS)
  const slots: GuestAudioSlot[] = []
  for (let idx = 0; idx < connection.slots.length; idx++) {
    const backing = connection.slots[idx]!
    const ring = new AudioPcmRing(backing.buffer)
    slots[idx] = {
      slotIndex: backing.slotIndex,
      direction: backing.direction,
      ring,
      header: ring.header,
      cancelledGeneration: undefined,
    }
  }
  if (slots.length === 0) {
    throw new ProcessError(EBADF, "Audio connection has no pre-attached slots")
  }

  const registry = createActiveRegistry({
    slots,
    revocation,
    memory,
    live,
    signals,
    send,
  })
  const imports: WebAssembly.Imports = objectCreate(null)
  imports[WasmImportModule.RuntimeAudio] = createAudioImports(
    registry,
    live,
    signals.signalDispatcher,
  )

  return {
    imports,
    detach() {
      reflectApply(closeMethod, port, [])
    },
    dispose() {
      try {
        registry.dispose()
      } finally {
        reflectApply(closeMethod, port, [])
      }
    },
  }
}
