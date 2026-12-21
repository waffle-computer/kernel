import { allocateSharedControl } from "../../memory/control.js"
import { bytes } from "../../memory/platform.js"
import type { BufferCharge, RuntimeReservations } from "../../memory/reservations.js"
import {
  atomicsAdd,
  atomicsCompareExchange,
  atomicsLoad,
  atomicsNotify,
  atomicsStore,
  atomicsWaitAsyncFor,
  cancelTimeout,
  Int32ArrayConstructor,
  MessageChannelConstructor,
  scheduleTimeout,
} from "../../proc/intrinsics.js"
import {
  AUDIO_DEFAULT_QUANTUM_FRAMES,
  AUDIO_ERRNO,
  AUDIO_HEADER_BYTES,
  AUDIO_LIMITS,
  AUDIO_MAX_CHANNELS,
  AUDIO_MIN_CHANNELS,
  AUDIO_REVOCATION_BYTES,
  AUDIO_REVOCATION_WORDS,
  AUDIO_WORKLET_PROCESSOR_NAME,
  AudioAtomicValue,
  AudioContextStateCode,
  AudioContextStateName,
  AudioDirection,
  AudioGuestMessageType,
  AudioHeaderWord,
  AudioLockState,
  AudioOpenFlag,
  AudioOpenStatus,
  AudioRevocationCell,
  AudioSlotState,
  AudioWorkletMessageType,
  AudioWorkletReplyType,
  AudioWorkletSlotState,
  audioContextCodeToState,
  audioContextStateToCode,
  computePrefillFrames,
  resolveCapacityFrames,
  type AudioGrant,
  type AudioGrantOptions,
  type AudioGuestMessage,
  type AudioOpenMessage,
  type AudioOwner,
  type AudioResumeOptions,
  type AudioSession,
  type AudioSlotBacking,
  type AudioThreadPort,
  type AudioWorkletCommand,
  type AudioWorkletReply,
} from "./protocol.js"
import { AudioPcmRing, initializeAudioSlotBuffer } from "./ring.js"

/** Minimal Web Audio track interface for real `MediaStreamTrack` and typed test doubles. */
export interface AudioMediaTrackLike {
  stop(): void
}

/** Minimal Web Audio MediaStream interface for real `MediaStream` and typed test doubles. */
export interface AudioMediaStreamLike {
  getAudioTracks(): readonly AudioMediaTrackLike[]
}

/** Minimal Web Audio source node interface for real `MediaStreamAudioSourceNode` and test doubles. */
export interface AudioMediaSourceNodeLike {
  connect(destination: AudioWorkletNodeLike): void
  disconnect(): void
}

/** Minimal `AudioWorkletNode` port surface. */
interface AudioWorkletPortLike {
  onmessage: ((event: { readonly data: unknown }) => void) | null
  postMessage(message: AudioWorkletCommand): void
  close?(): void
}

/** Minimal `AudioWorkletNode` surface for real Web Audio and deterministic unit tests. */
export interface AudioWorkletNodeLike {
  readonly port: AudioWorkletPortLike
  onprocessorerror: ((event: unknown) => void) | null
  connect(destination: unknown): void
  disconnect(): void
}

/** Minimal `AudioContext` surface for real Web Audio and deterministic unit tests. */
export interface AudioContextLike {
  readonly state: string
  readonly sampleRate: number
  readonly baseLatency?: number
  readonly outputLatency?: number
  readonly destination: unknown
  readonly audioWorklet: {
    addModule(url: string): Promise<void>
  }
  onstatechange: (() => void) | null
  resume(): Promise<void>
  close(): Promise<void>
  createMediaStreamSource(stream: AudioMediaStreamLike): AudioMediaSourceNodeLike
}

interface AudioWorkletNodeInit {
  readonly numberOfInputs: number
  readonly numberOfOutputs: number
  readonly outputChannelCount: readonly number[]
}

export interface AudioOwnerOptions {
  readonly reservations?: RuntimeReservations
  readonly workletUrl?: string
  readonly createContext?: () => AudioContextLike
  readonly createWorkletNode?: (
    context: AudioContextLike,
    name: string,
    init: AudioWorkletNodeInit,
  ) => AudioWorkletNodeLike
  readonly getUserMedia?: (constraints: MediaStreamConstraints) => Promise<AudioMediaStreamLike>
  readonly quantumFrames?: number
  readonly detachTimeoutMs?: number
  readonly reuseLockTimeoutMs?: number
  readonly resumeTimeoutMs?: number
}

interface ValidatedGrantOptions {
  readonly playback: boolean
  readonly capture: boolean
  readonly maxPlaybackStreams: number
  readonly maxCaptureStreams: number
  readonly slotBytes: number
}

interface ManagedSlot {
  readonly slotKey: number
  readonly slotIndex: number
  readonly direction: AudioDirection
  readonly slotBytes: number
  readonly buffer: SharedArrayBuffer
  readonly ring: AudioPcmRing
  readonly header: Int32Array
  attachedGeneration: number | undefined
  captureConsumerKey: string | undefined
  pendingCancelGenerations: Set<number>
  inFlightOpenGeneration: number | undefined
  detachFailed: boolean
}

interface PendingAck {
  readonly resolve: (ok: boolean) => void
  readonly timer: ReturnType<typeof scheduleTimeout>
}

interface ManagedGrant {
  readonly id: number
  readonly options: ValidatedGrantOptions
  readonly revocationBuffer: SharedArrayBuffer
  readonly revocation: Int32Array
  readonly slots: readonly ManagedSlot[]
  readonly charges: BufferCharge[]
  readonly pagePorts: Set<MessagePort>
  readonly initialPort: MessagePort
  readonly initialGuestPort: MessagePort
  initialClaimed: boolean
  exposed: boolean
  chargesSettled: boolean
  revoked: boolean
  serviceProven: boolean
  retirePromise: Promise<void> | undefined
  resolveRetired: (() => void) | undefined
  readonly retiredReady: Promise<void>
}

const CAPTURE_CONSTRAINTS: MediaStreamConstraints = Object.freeze({
  audio: Object.freeze({
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false,
  }),
})

const VALID_OPEN_FLAGS_MASK = AudioOpenFlag.EXACT_RATE
const DEFAULT_OUTPUT_CHANNELS = 2
const MICROSECONDS_PER_SECOND = 1_000_000

function defaultWorkletUrl(): string {
  return new URL("./worklet.js", import.meta.url).href
}

function defaultCreateContext(): AudioContextLike {
  const Ctor = globalThis.AudioContext
  if (typeof Ctor !== "function") {
    throw new Error("Web Audio AudioContext is unavailable in this realm")
  }
  return new Ctor() as unknown as AudioContextLike
}

function defaultCreateWorkletNode(
  context: AudioContextLike,
  name: string,
  init: AudioWorkletNodeInit,
): AudioWorkletNodeLike {
  const Ctor = globalThis.AudioWorkletNode
  if (typeof Ctor !== "function") {
    throw new Error("Web Audio AudioWorkletNode is unavailable in this realm")
  }
  return new Ctor(context as unknown as BaseAudioContext, name, {
    numberOfInputs: init.numberOfInputs,
    numberOfOutputs: init.numberOfOutputs,
    outputChannelCount: Array.from(init.outputChannelCount),
  }) as unknown as AudioWorkletNodeLike
}

function defaultGetUserMedia(constraints: MediaStreamConstraints): Promise<AudioMediaStreamLike> {
  const devices = globalThis.navigator?.mediaDevices
  if (!devices || typeof devices.getUserMedia !== "function") {
    return Promise.reject(new Error("navigator.mediaDevices.getUserMedia is unavailable"))
  }
  return devices.getUserMedia(constraints)
}

function validateBooleanFlag(value: unknown, field: string): boolean {
  if (value === undefined) return false
  if (typeof value !== "boolean") {
    throw new TypeError(`Audio grant option '${field}' must be a boolean`)
  }
  return value
}

function validateStreamCount(
  enabled: boolean,
  requested: number | undefined,
  defaultCount: number,
  maxPerGrant: number,
  field: string,
): number {
  if (!enabled) {
    if (requested !== undefined && requested !== 0) {
      throw new RangeError(`Audio grant option '${field}' must be 0 when capability is disabled`)
    }
    return 0
  }
  if (requested === undefined) return defaultCount
  if (!Number.isInteger(requested) || requested < 1 || requested > maxPerGrant) {
    throw new RangeError(`Audio grant option '${field}' must be an integer in 1..${maxPerGrant}`)
  }
  return requested
}

function validateSlotBytes(requested: number | undefined): number {
  if (requested === undefined) return AUDIO_LIMITS.defaultSlotBytes
  if (
    !Number.isInteger(requested) ||
    requested < AUDIO_LIMITS.minSlotBytes ||
    requested > AUDIO_LIMITS.maxSlotBytes ||
    requested % AUDIO_LIMITS.slotBytesAlign !== 0
  ) {
    throw new RangeError(
      `Audio grant slotBytes must be a ${AUDIO_LIMITS.slotBytesAlign}-byte multiple in ${AUDIO_LIMITS.minSlotBytes}..${AUDIO_LIMITS.maxSlotBytes}`,
    )
  }
  return requested
}

function validateGrantOptions(options: AudioGrantOptions): ValidatedGrantOptions {
  if (typeof options !== "object" || options === null) {
    throw new TypeError("Audio grant options must be an object")
  }
  const playback = validateBooleanFlag(options.playback, "playback")
  const capture = validateBooleanFlag(options.capture, "capture")
  if (!playback && !capture) {
    throw new TypeError("Audio grant must enable playback, capture, or both")
  }
  const maxPlaybackStreams = validateStreamCount(
    playback,
    options.maxPlaybackStreams,
    AUDIO_LIMITS.defaultMaxPlaybackStreams,
    AUDIO_LIMITS.maxPlaybackStreamsPerGrant,
    "maxPlaybackStreams",
  )
  const maxCaptureStreams = validateStreamCount(
    capture,
    options.maxCaptureStreams,
    AUDIO_LIMITS.defaultMaxCaptureStreams,
    AUDIO_LIMITS.maxCaptureStreamsPerGrant,
    "maxCaptureStreams",
  )
  const slotBytes = validateSlotBytes(options.slotBytes)
  return { playback, capture, maxPlaybackStreams, maxCaptureStreams, slotBytes }
}

function isAudioGuestMessage(value: unknown): value is AudioGuestMessage {
  return typeof value === "object" && value !== null && "type" in value
}

function isWorkletReply(value: unknown): value is AudioWorkletReply {
  return typeof value === "object" && value !== null && "type" in value
}

function stopMediaStreamTracks(stream: AudioMediaStreamLike): void {
  for (const track of stream.getAudioTracks()) {
    try {
      track.stop()
    } catch {
      /* Continue stopping remaining tracks. */
    }
  }
}

function bumpSlotWake(header: Int32Array): void {
  atomicsAdd(header, AudioHeaderWord.WAKE, AudioAtomicValue.ONE)
  atomicsNotify(header, AudioHeaderWord.WAKE)
}

function settleOpenStatus(header: Int32Array, status: number): void {
  atomicsStore(header, AudioHeaderWord.OPEN_STATUS, status)
  atomicsNotify(header, AudioHeaderWord.OPEN_STATUS)
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const timer = scheduleTimeout(() => {
      if (settled) return
      settled = true
      reject(new Error(message))
    }, timeoutMs)
    promise.then(
      (value) => {
        if (settled) return
        settled = true
        cancelTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        if (settled) return
        settled = true
        cancelTimeout(timer)
        reject(error)
      },
    )
  })
}

async function acquireGuestLockAsync(header: Int32Array, timeoutMs: number): Promise<boolean> {
  const deadline = performance.now() + timeoutMs
  for (;;) {
    if (
      atomicsCompareExchange(
        header,
        AudioHeaderWord.GUEST_LOCK,
        AudioLockState.FREE,
        AudioLockState.HELD,
      ) === AudioLockState.FREE
    ) {
      return true
    }
    const remaining = deadline - performance.now()
    if (remaining <= 0) return false
    const wait = atomicsWaitAsyncFor(
      header,
      AudioHeaderWord.GUEST_LOCK,
      AudioLockState.HELD,
      Math.min(AUDIO_LIMITS.waitSliceMs, remaining),
    )
    if (wait.async) await wait.value
  }
}

async function waitForInFlightZero(
  header: Int32Array,
  shouldAbort: () => boolean,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = performance.now() + timeoutMs
  for (;;) {
    if (atomicsLoad(header, AudioHeaderWord.IN_FLIGHT_GUEST_OPS) === AudioAtomicValue.ZERO) {
      return true
    }
    if (shouldAbort()) return false
    const remaining = deadline - performance.now()
    if (remaining <= 0) return false
    const seen = atomicsLoad(header, AudioHeaderWord.CLOSE_WAKE)
    if (atomicsLoad(header, AudioHeaderWord.IN_FLIGHT_GUEST_OPS) === AudioAtomicValue.ZERO) {
      return true
    }
    const wait = atomicsWaitAsyncFor(
      header,
      AudioHeaderWord.CLOSE_WAKE,
      seen,
      Math.min(AUDIO_LIMITS.waitSliceMs, remaining),
    )
    if (wait.async) await wait.value
  }
}

/**
 * Shared microphone capture coordinator. Coalesces concurrent `getUserMedia()` calls, binds each
 * pending open to `(grantId, slotIndex, generation)`, never blocks teardown on pending prompts,
 * and stops every `MediaStreamTrack` as soon as the last live capture consumer leaves.
 */
class CaptureCoordinator {
  private readonly consumers = new Set<string>()
  private stream: AudioMediaStreamLike | undefined
  private sourceNode: AudioMediaSourceNodeLike | undefined
  private pendingStream: Promise<AudioMediaStreamLike> | undefined
  private disposed = false

  constructor(
    private readonly getUserMedia: (
      constraints: MediaStreamConstraints,
    ) => Promise<AudioMediaStreamLike>,
  ) {}

  async acquire(
    consumerKey: string,
    isStillLive: () => boolean,
    connectTarget: () => { context: AudioContextLike; node: AudioWorkletNodeLike } | undefined,
  ): Promise<boolean> {
    if (this.disposed || !isStillLive()) return false
    this.consumers.add(consumerKey)
    const stream = await this.ensureStream()
    if (!stream) {
      this.consumers.delete(consumerKey)
      return false
    }
    if (this.disposed || !isStillLive() || !this.consumers.has(consumerKey)) {
      this.consumers.delete(consumerKey)
      this.stopIfUnused()
      return false
    }
    const target = connectTarget()
    if (!target) {
      this.consumers.delete(consumerKey)
      this.stopIfUnused()
      return false
    }
    if (!this.sourceNode) {
      const source = target.context.createMediaStreamSource(stream)
      source.connect(target.node)
      this.sourceNode = source
    }
    return true
  }

  release(consumerKey: string): void {
    if (!this.consumers.delete(consumerKey)) return
    this.stopIfUnused()
  }

  dispose(): void {
    this.disposed = true
    this.consumers.clear()
    this.stopActiveStream()
  }

  private async ensureStream(): Promise<AudioMediaStreamLike | undefined> {
    if (this.stream) return this.stream
    if (!this.pendingStream) {
      const pending = this.getUserMedia(CAPTURE_CONSTRAINTS)
      this.pendingStream = pending
      pending.then(
        (resolved) => {
          if (this.pendingStream === pending) this.pendingStream = undefined
          if (this.disposed || this.consumers.size === 0) {
            stopMediaStreamTracks(resolved)
            return
          }
          this.stream = resolved
        },
        () => {
          if (this.pendingStream === pending) this.pendingStream = undefined
        },
      )
    }
    try {
      return await this.pendingStream
    } catch {
      return undefined
    }
  }

  private stopIfUnused(): void {
    if (this.consumers.size > 0) return
    this.stopActiveStream()
  }

  private stopActiveStream(): void {
    if (this.sourceNode) {
      try {
        this.sourceNode.disconnect()
      } catch {
        /* Ignore disconnect errors on closing context. */
      }
      this.sourceNode = undefined
    }
    if (this.stream) {
      const active = this.stream
      this.stream = undefined
      stopMediaStreamTracks(active)
    }
  }
}

const CAPTURE_DENIED_ERROR_NAMES = new Set(["NotAllowedError", "PermissionDeniedError"])

function captureErrorErrno(error: unknown): number {
  if (error instanceof DOMException && CAPTURE_DENIED_ERROR_NAMES.has(error.name)) {
    return AUDIO_ERRNO.ACCES
  }
  return AUDIO_ERRNO.IO
}

/**
 * Create the lazy page-owned Web Audio service (`AudioOwner`).
 * Manages one shared `AudioContext`, one shared `WaffleAudioMixerProcessor` worklet node,
 * one `CaptureCoordinator`, and per-image directional grants charged to the page ledger.
 */
export function createAudioOwner(options: AudioOwnerOptions = {}): AudioOwner {
  const reservations = options.reservations
  const workletUrl = options.workletUrl ?? defaultWorkletUrl()
  const createContext = options.createContext ?? defaultCreateContext
  const createWorkletNode = options.createWorkletNode ?? defaultCreateWorkletNode
  const getUserMedia = options.getUserMedia ?? defaultGetUserMedia
  const quantumFrames = options.quantumFrames ?? AUDIO_DEFAULT_QUANTUM_FRAMES
  const detachTimeoutMs = options.detachTimeoutMs ?? AUDIO_LIMITS.defaultDetachTimeoutMs
  const reuseLockTimeoutMs = options.reuseLockTimeoutMs ?? AUDIO_LIMITS.defaultReuseLockTimeoutMs
  const defaultResumeTimeoutMs = options.resumeTimeoutMs ?? AUDIO_LIMITS.defaultResumeTimeoutMs

  const captureCoordinator = new CaptureCoordinator(getUserMedia)
  const grants = new Map<number, ManagedGrant>()
  const pendingAttachAcks = new Map<string, PendingAck>()
  const pendingDetachAcks = new Map<string, PendingAck>()
  let pendingShutdownAck: PendingAck | undefined

  let nextGrantId = 1
  let nextSlotKey = 1
  let activePlaybackQuota = 0
  let activeCaptureQuota = 0
  let context: AudioContextLike | undefined
  let workletNode: AudioWorkletNodeLike | undefined
  let mixerInitPromise: Promise<boolean> | undefined
  let mixerFaulted = false
  let disposed = false
  let contextStateCode: AudioContextStateCode = AudioContextStateCode.UNINITIALIZED

  const allocateFixedBuffer = (length: number, charges: BufferCharge[]): SharedArrayBuffer => {
    if (reservations) {
      const buffer = reservations.buffer("control", { kind: "fixed-buffer", length: bytes(length) })
      const charge = reservations.charge("control", buffer)
      if (charge) {
        charge.defer()
        charges.push(charge)
      }
      return buffer
    }
    return allocateSharedControl(length)
  }

  const rollbackCharges = (charges: readonly BufferCharge[]): void => {
    for (const charge of charges) {
      charge.undefer()
      charge.release()
    }
  }

  const broadcastContextState = (nextCode: AudioContextStateCode): void => {
    contextStateCode = nextCode
    const latencyUs = currentOutputLatencyUs()
    for (const grant of grants.values()) {
      for (const slot of grant.slots) {
        atomicsStore(slot.header, AudioHeaderWord.CONTEXT_STATE, nextCode)
        if (latencyUs > 0) {
          atomicsStore(slot.header, AudioHeaderWord.OUTPUT_LATENCY_US, latencyUs)
        }
        bumpSlotWake(slot.header)
      }
    }
    if (workletNode && !mixerFaulted && latencyUs > 0) {
      workletNode.port.postMessage({
        type: AudioWorkletMessageType.SET_LATENCY,
        outputLatencyUs: latencyUs,
      })
    }
  }

  const currentOutputLatencyUs = (): number => {
    if (!context) return 0
    if (typeof context.outputLatency === "number" && context.outputLatency > 0) {
      return Math.round(context.outputLatency * MICROSECONDS_PER_SECOND)
    }
    if (typeof context.baseLatency === "number" && context.baseLatency > 0) {
      return Math.round(context.baseLatency * MICROSECONDS_PER_SECOND)
    }
    return 0
  }

  const handleWorkletReply = (raw: unknown): void => {
    if (!isWorkletReply(raw)) return
    if (raw.type === AudioWorkletReplyType.ATTACH_ACK) {
      const key = `${raw.slotKey}:${raw.generation}`
      const pending = pendingAttachAcks.get(key)
      if (!pending) return
      pendingAttachAcks.delete(key)
      cancelTimeout(pending.timer)
      pending.resolve(raw.ok)
      return
    }
    if (raw.type === AudioWorkletReplyType.DETACH_ACK) {
      const key = `${raw.slotKey}:${raw.generation}`
      const pending = pendingDetachAcks.get(key)
      if (!pending) return
      pendingDetachAcks.delete(key)
      cancelTimeout(pending.timer)
      pending.resolve(true)
      return
    }
    if (raw.type === AudioWorkletReplyType.SHUTDOWN_ACK && pendingShutdownAck) {
      const pending = pendingShutdownAck
      pendingShutdownAck = undefined
      cancelTimeout(pending.timer)
      pending.resolve(true)
    }
  }

  const handleProcessorError = (): void => {
    if (mixerFaulted) return
    mixerFaulted = true
    contextStateCode = AudioContextStateCode.CLOSED
    captureCoordinator.dispose()
    for (const [key, pending] of Array.from(pendingAttachAcks.entries())) {
      pendingAttachAcks.delete(key)
      cancelTimeout(pending.timer)
      pending.resolve(false)
    }
    for (const [key, pending] of Array.from(pendingDetachAcks.entries())) {
      pendingDetachAcks.delete(key)
      cancelTimeout(pending.timer)
      pending.resolve(false)
    }
    for (const grant of grants.values()) {
      for (const slot of grant.slots) {
        if (slot.attachedGeneration !== undefined) {
          slot.detachFailed = true
          grant.serviceProven = false
        }
        atomicsStore(slot.header, AudioHeaderWord.WORKLET_STATE, AudioWorkletSlotState.FAULTED)
        atomicsStore(slot.header, AudioHeaderWord.CONTEXT_STATE, AudioContextStateCode.CLOSED)
        atomicsCompareExchange(
          slot.header,
          AudioHeaderWord.TERMINAL_ERRNO,
          AudioAtomicValue.ZERO,
          AUDIO_ERRNO.IO,
        )
        atomicsCompareExchange(
          slot.header,
          AudioHeaderWord.OPEN_STATUS,
          AudioOpenStatus.PENDING,
          AUDIO_ERRNO.IO,
        )
        atomicsNotify(slot.header, AudioHeaderWord.OPEN_STATUS)
        bumpSlotWake(slot.header)
      }
    }
  }

  const ensureContext = (): AudioContextLike => {
    if (context) return context
    const created = createContext()
    context = created
    contextStateCode = audioContextStateToCode(created.state)
    created.onstatechange = () => {
      if (mixerFaulted || disposed) return
      broadcastContextState(audioContextStateToCode(created.state))
    }
    broadcastContextState(contextStateCode)
    return created
  }

  const ensureMixer = async (): Promise<boolean> => {
    if (disposed || mixerFaulted) return false
    if (workletNode) return true
    if (mixerInitPromise) return mixerInitPromise
    const init = (async (): Promise<boolean> => {
      try {
        const ctx = ensureContext()
        await ctx.audioWorklet.addModule(workletUrl)
        if (disposed || mixerFaulted) return false
        const node = createWorkletNode(ctx, AUDIO_WORKLET_PROCESSOR_NAME, {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          outputChannelCount: [DEFAULT_OUTPUT_CHANNELS],
        })
        node.port.onmessage = (event) => handleWorkletReply(event.data)
        node.onprocessorerror = () => handleProcessorError()
        node.connect(ctx.destination)
        workletNode = node
        const latencyUs = currentOutputLatencyUs()
        if (latencyUs > 0) {
          node.port.postMessage({
            type: AudioWorkletMessageType.SET_LATENCY,
            outputLatencyUs: latencyUs,
          })
        }
        return true
      } catch {
        handleProcessorError()
        return false
      } finally {
        mixerInitPromise = undefined
      }
    })()
    mixerInitPromise = init
    return init
  }

  const sendWorkletAttach = (slot: ManagedSlot, generation: number): Promise<boolean> => {
    if (!workletNode || mixerFaulted || disposed) return Promise.resolve(false)
    const key = `${slot.slotKey}:${generation}`
    return new Promise<boolean>((resolve) => {
      const timer = scheduleTimeout(() => {
        pendingAttachAcks.delete(key)
        resolve(false)
      }, detachTimeoutMs)
      pendingAttachAcks.set(key, { resolve, timer })
      workletNode!.port.postMessage({
        type: AudioWorkletMessageType.ATTACH,
        slotKey: slot.slotKey,
        generation,
        direction: slot.direction,
        buffer: slot.buffer,
      })
    })
  }

  const sendWorkletDetach = (slot: ManagedSlot, generation: number): Promise<boolean> => {
    if (!workletNode || mixerFaulted) return Promise.resolve(false)
    const key = `${slot.slotKey}:${generation}`
    return new Promise<boolean>((resolve) => {
      const timer = scheduleTimeout(() => {
        pendingDetachAcks.delete(key)
        resolve(false)
      }, detachTimeoutMs)
      pendingDetachAcks.set(key, { resolve, timer })
      workletNode!.port.postMessage({
        type: AudioWorkletMessageType.DETACH,
        slotKey: slot.slotKey,
        generation,
      })
    })
  }

  const releaseSlotCapture = (slot: ManagedSlot): void => {
    if (!slot.captureConsumerKey) return
    const key = slot.captureConsumerKey
    slot.captureConsumerKey = undefined
    captureCoordinator.release(key)
  }

  const recycleSlotAfterDetach = async (
    grant: ManagedGrant,
    slot: ManagedSlot,
    generation: number,
    expectedState: AudioSlotState,
  ): Promise<void> => {
    if (grant.revoked || disposed || slot.detachFailed) return
    if (expectedState === AudioSlotState.CLOSING) {
      const drained = await waitForInFlightZero(
        slot.header,
        () => grant.revoked || disposed,
        reuseLockTimeoutMs,
      )
      if (!drained || grant.revoked || disposed) return
    }
    const locked = await acquireGuestLockAsync(slot.header, reuseLockTimeoutMs)
    if (!locked) {
      atomicsStore(slot.header, AudioHeaderWord.SLOT_STATE, AudioSlotState.RETIRED)
      bumpSlotWake(slot.header)
      return
    }
    try {
      const currentGen = atomicsLoad(slot.header, AudioHeaderWord.GENERATION)
      const currentState = atomicsLoad(slot.header, AudioHeaderWord.SLOT_STATE)
      if (currentGen !== generation || currentState !== expectedState) return
      if (grant.revoked || disposed || generation >= AUDIO_LIMITS.maxGeneration) {
        atomicsStore(slot.header, AudioHeaderWord.SLOT_STATE, AudioSlotState.RETIRED)
        bumpSlotWake(slot.header)
        return
      }
      slot.ring.resetForReuse(generation + 1, contextStateCode)
    } finally {
      slot.ring.unlockGuest()
    }
  }

  const detachSlotForClose = async (
    grant: ManagedGrant,
    slot: ManagedSlot,
    generation: number,
    expectedState: AudioSlotState,
  ): Promise<void> => {
    releaseSlotCapture(slot)
    if (slot.attachedGeneration === generation) {
      const detached = await sendWorkletDetach(slot, generation)
      if (!detached) {
        slot.detachFailed = true
        grant.serviceProven = false
        atomicsStore(slot.header, AudioHeaderWord.SLOT_STATE, AudioSlotState.RETIRED)
        bumpSlotWake(slot.header)
        return
      }
      if (slot.attachedGeneration === generation) slot.attachedGeneration = undefined
    }
    await recycleSlotAfterDetach(grant, slot, generation, expectedState)
  }

  const handleOpenMessage = async (grant: ManagedGrant, msg: AudioOpenMessage): Promise<void> => {
    const slot = grant.slots[msg.slotIndex]
    if (!slot || slot.direction !== msg.direction) return
    const generation = msg.generation
    const isStillLive = (): boolean =>
      !grant.revoked &&
      !disposed &&
      !mixerFaulted &&
      !slot.pendingCancelGenerations.has(generation) &&
      atomicsLoad(slot.header, AudioHeaderWord.GENERATION) === generation &&
      atomicsLoad(slot.header, AudioHeaderWord.SLOT_STATE) === AudioSlotState.OPENING

    if (!isStillLive()) return
    slot.inFlightOpenGeneration = generation

    const finishOpenFailure = async (errno: number): Promise<void> => {
      releaseSlotCapture(slot)
      const cancelled = slot.pendingCancelGenerations.has(generation)
      slot.pendingCancelGenerations.delete(generation)
      if (slot.inFlightOpenGeneration === generation) slot.inFlightOpenGeneration = undefined
      if (slot.attachedGeneration === generation) {
        const detached = await sendWorkletDetach(slot, generation)
        if (!detached) {
          slot.detachFailed = true
          grant.serviceProven = false
        } else {
          slot.attachedGeneration = undefined
        }
      }
      settleOpenStatus(slot.header, cancelled ? AUDIO_ERRNO.INTR : errno)
      if (cancelled) {
        await recycleSlotAfterDetach(grant, slot, generation, AudioSlotState.OPENING)
      }
    }

    if (
      msg.channels < AUDIO_MIN_CHANNELS ||
      msg.channels > AUDIO_MAX_CHANNELS ||
      (msg.flags & ~VALID_OPEN_FLAGS_MASK) !== 0
    ) {
      await finishOpenFailure(AUDIO_ERRNO.INVAL)
      return
    }
    const capacityFrames = resolveCapacityFrames(
      slot.slotBytes,
      msg.channels,
      msg.ringFrames,
      quantumFrames,
    )
    if (capacityFrames === 0) {
      await finishOpenFailure(AUDIO_ERRNO.INVAL)
      return
    }

    const mixerReady = await ensureMixer()
    if (!mixerReady || !isStillLive()) {
      await finishOpenFailure(mixerFaulted ? AUDIO_ERRNO.IO : AUDIO_ERRNO.PIPE)
      return
    }

    const sampleRate = context!.sampleRate
    if ((msg.flags & AudioOpenFlag.EXACT_RATE) !== 0 && msg.sampleRate !== sampleRate) {
      await finishOpenFailure(AUDIO_ERRNO.NOTSUP)
      return
    }

    if (slot.direction === AudioDirection.CAPTURE) {
      const consumerKey = `${grant.id}:${slot.slotIndex}:${generation}`
      slot.captureConsumerKey = consumerKey
      try {
        const acquired = await captureCoordinator.acquire(consumerKey, isStillLive, () =>
          context && workletNode && !mixerFaulted && !disposed
            ? { context, node: workletNode }
            : undefined,
        )
        if (!acquired || !isStillLive()) {
          await finishOpenFailure(grant.revoked || disposed ? AUDIO_ERRNO.PIPE : AUDIO_ERRNO.ACCES)
          return
        }
      } catch (error) {
        await finishOpenFailure(captureErrorErrno(error))
        return
      }
    }

    const baseLatency = typeof context!.baseLatency === "number" ? context!.baseLatency : 0
    const prefillFrames = computePrefillFrames(
      sampleRate,
      baseLatency,
      capacityFrames,
      quantumFrames,
    )
    atomicsStore(slot.header, AudioHeaderWord.SAMPLE_RATE, sampleRate | 0)
    atomicsStore(slot.header, AudioHeaderWord.CHANNELS, msg.channels | 0)
    atomicsStore(slot.header, AudioHeaderWord.CAPACITY_FRAMES, capacityFrames | 0)
    atomicsStore(slot.header, AudioHeaderWord.QUANTUM_FRAMES, quantumFrames | 0)
    atomicsStore(slot.header, AudioHeaderWord.PREFILL_FRAMES, prefillFrames | 0)
    atomicsStore(slot.header, AudioHeaderWord.CONTEXT_STATE, contextStateCode)
    atomicsStore(slot.header, AudioHeaderWord.OUTPUT_LATENCY_US, currentOutputLatencyUs())

    slot.attachedGeneration = generation
    const attached = await sendWorkletAttach(slot, generation)
    if (!attached || !isStillLive()) {
      if (!attached) slot.attachedGeneration = undefined
      await finishOpenFailure(mixerFaulted ? AUDIO_ERRNO.IO : AUDIO_ERRNO.PIPE)
      return
    }

    if (slot.inFlightOpenGeneration === generation) slot.inFlightOpenGeneration = undefined
    atomicsStore(slot.header, AudioHeaderWord.SLOT_STATE, AudioSlotState.OPEN)
    settleOpenStatus(slot.header, AudioOpenStatus.READY)
  }

  const handleCancelOpenMessage = (
    grant: ManagedGrant,
    slotIndex: number,
    generation: number,
  ): void => {
    const slot = grant.slots[slotIndex]
    if (!slot) return
    slot.pendingCancelGenerations.add(generation)
    releaseSlotCapture(slot)
    settleOpenStatus(slot.header, AUDIO_ERRNO.INTR)
    if (slot.inFlightOpenGeneration !== generation) {
      void detachSlotForClose(grant, slot, generation, AudioSlotState.OPENING)
    }
  }

  const handleCloseMessage = (grant: ManagedGrant, slotIndex: number, generation: number): void => {
    const slot = grant.slots[slotIndex]
    if (!slot) return
    void detachSlotForClose(grant, slot, generation, AudioSlotState.CLOSING)
  }

  const handleGuestMessage = (grant: ManagedGrant, raw: unknown): void => {
    if (grant.revoked || disposed || !isAudioGuestMessage(raw)) return
    if (raw.type === AudioGuestMessageType.OPEN) {
      void handleOpenMessage(grant, raw)
      return
    }
    if (raw.type === AudioGuestMessageType.CANCEL_OPEN) {
      handleCancelOpenMessage(grant, raw.slotIndex, raw.generation)
      return
    }
    if (raw.type === AudioGuestMessageType.CLOSE) {
      handleCloseMessage(grant, raw.slotIndex, raw.generation)
    }
  }

  const bindPagePort = (grant: ManagedGrant, port: MessagePort): void => {
    port.onmessage = (event: MessageEvent<unknown>) => {
      handleGuestMessage(grant, event.data)
    }
  }

  const createClosedThreadPort = (): AudioThreadPort => {
    const channel = new MessageChannelConstructor()
    channel.port1.close()
    return {
      port: channel.port2,
      revoke() {},
      closeUnposted() {
        channel.port2.close()
      },
    }
  }

  const wrapThreadPort = (
    grant: ManagedGrant,
    pagePort: MessagePort,
    guestPort: MessagePort,
  ): AudioThreadPort => {
    let closed = false
    const revoke = (): void => {
      if (closed) return
      closed = true
      grant.pagePorts.delete(pagePort)
      pagePort.onmessage = null
      pagePort.close()
    }
    return {
      port: guestPort,
      revoke,
      closeUnposted() {
        revoke()
        guestPort.close()
      },
    }
  }

  const revokeGrant = (grant: ManagedGrant): void => {
    if (grant.revoked) return
    grant.revoked = true
    activePlaybackQuota -= grant.options.maxPlaybackStreams
    activeCaptureQuota -= grant.options.maxCaptureStreams
    atomicsStore(grant.revocation, AudioRevocationCell.FLAG, AudioRevocationCell.REVOKED)
    atomicsNotify(grant.revocation, AudioRevocationCell.FLAG)

    for (const port of Array.from(grant.pagePorts)) {
      port.onmessage = null
      port.close()
    }
    grant.pagePorts.clear()

    const detachPromises: Promise<void>[] = []
    for (const slot of grant.slots) {
      releaseSlotCapture(slot)
      atomicsStore(slot.header, AudioHeaderWord.SLOT_REVOKED, AudioRevocationCell.REVOKED)
      atomicsCompareExchange(
        slot.header,
        AudioHeaderWord.TERMINAL_ERRNO,
        AudioAtomicValue.ZERO,
        AUDIO_ERRNO.PIPE,
      )
      atomicsCompareExchange(
        slot.header,
        AudioHeaderWord.OPEN_STATUS,
        AudioOpenStatus.PENDING,
        AUDIO_ERRNO.PIPE,
      )
      atomicsNotify(slot.header, AudioHeaderWord.OPEN_STATUS)
      bumpSlotWake(slot.header)
      if (slot.attachedGeneration !== undefined) {
        const gen = slot.attachedGeneration
        detachPromises.push(
          sendWorkletDetach(slot, gen).then((detached) => {
            if (!detached) {
              slot.detachFailed = true
              grant.serviceProven = false
              return
            }
            if (slot.attachedGeneration === gen) slot.attachedGeneration = undefined
          }),
        )
      }
    }

    grant.retirePromise = Promise.all(detachPromises).then(() => {
      grants.delete(grant.id)
      grant.resolveRetired?.()
    })
  }

  const createGrant = (rawOptions: AudioGrantOptions): AudioGrant => {
    if (disposed) throw new Error("Audio owner is disposed")
    const validated = validateGrantOptions(rawOptions)
    if (
      activePlaybackQuota + validated.maxPlaybackStreams >
      AUDIO_LIMITS.maxPlaybackStreamsRuntime
    ) {
      throw new RangeError("Runtime playback stream quota exceeded")
    }
    if (activeCaptureQuota + validated.maxCaptureStreams > AUDIO_LIMITS.maxCaptureStreamsRuntime) {
      throw new RangeError("Runtime capture stream quota exceeded")
    }

    const charges: BufferCharge[] = []
    let revocationBuffer: SharedArrayBuffer
    const managedSlots: ManagedSlot[] = []
    const backings: AudioSlotBacking[] = []

    try {
      revocationBuffer = allocateFixedBuffer(AUDIO_REVOCATION_BYTES, charges)
      let slotIndex = 0
      const addSlots = (count: number, direction: AudioDirection): void => {
        for (let idx = 0; idx < count; idx++) {
          const buffer = allocateFixedBuffer(AUDIO_HEADER_BYTES + validated.slotBytes, charges)
          initializeAudioSlotBuffer(
            buffer,
            slotIndex,
            direction,
            validated.slotBytes,
            contextStateCode,
          )
          const ring = new AudioPcmRing(buffer)
          managedSlots.push({
            slotKey: nextSlotKey++,
            slotIndex,
            direction,
            slotBytes: validated.slotBytes,
            buffer,
            ring,
            header: ring.header,
            attachedGeneration: undefined,
            captureConsumerKey: undefined,
            pendingCancelGenerations: new Set(),
            inFlightOpenGeneration: undefined,
            detachFailed: false,
          })
          backings.push({
            slotIndex,
            direction,
            slotBytes: validated.slotBytes,
            buffer,
          })
          slotIndex++
        }
      }
      addSlots(validated.maxPlaybackStreams, AudioDirection.PLAYBACK)
      addSlots(validated.maxCaptureStreams, AudioDirection.CAPTURE)
    } catch (error) {
      rollbackCharges(charges)
      throw error
    }

    const revocation = new Int32ArrayConstructor(revocationBuffer, 0, AUDIO_REVOCATION_WORDS)
    const channel = new MessageChannelConstructor()
    let resolveRetired!: () => void
    const retiredReady = new Promise<void>((resolve) => {
      resolveRetired = resolve
    })

    const id = nextGrantId++
    const managed: ManagedGrant = {
      id,
      options: validated,
      revocationBuffer,
      revocation,
      slots: managedSlots,
      charges,
      pagePorts: new Set([channel.port1]),
      initialPort: channel.port1,
      initialGuestPort: channel.port2,
      initialClaimed: false,
      exposed: false,
      chargesSettled: false,
      revoked: false,
      serviceProven: true,
      retirePromise: undefined,
      resolveRetired,
      retiredReady,
    }
    activePlaybackQuota += validated.maxPlaybackStreams
    activeCaptureQuota += validated.maxCaptureStreams
    grants.set(id, managed)
    bindPagePort(managed, channel.port1)

    const connection = Object.freeze({
      port: channel.port2,
      revocation: revocationBuffer,
      slots: Object.freeze(backings),
    })

    return {
      id,
      playback: validated.playback,
      capture: validated.capture,
      maxPlaybackStreams: validated.maxPlaybackStreams,
      maxCaptureStreams: validated.maxCaptureStreams,
      slotBytes: validated.slotBytes,
      connection,
      attachThread(): AudioThreadPort {
        if (managed.revoked || disposed) return createClosedThreadPort()
        if (!managed.initialClaimed) {
          managed.initialClaimed = true
          return wrapThreadPort(managed, managed.initialPort, managed.initialGuestPort)
        }
        const nextChannel = new MessageChannelConstructor()
        managed.pagePorts.add(nextChannel.port1)
        bindPagePort(managed, nextChannel.port1)
        return wrapThreadPort(managed, nextChannel.port1, nextChannel.port2)
      },
      exposeCharges(): void {
        if (managed.exposed) return
        managed.exposed = true
        for (const charge of managed.charges) charge.expose()
      },
      dispose(): void {
        revokeGrant(managed)
      },
      retired(): Promise<void> {
        return managed.retirePromise ?? managed.retiredReady
      },
      get serviceProven(): boolean {
        return managed.serviceProven
      },
      settleCharges(outcome: {
        readonly everPosted: boolean
        readonly guestProven: boolean
      }): void {
        if (managed.chargesSettled) return
        managed.chargesSettled = true
        if (!outcome.everPosted) {
          rollbackCharges(managed.charges)
          return
        }
        if (!outcome.guestProven || !managed.serviceProven) {
          for (const charge of managed.charges) charge.unproven()
          return
        }
        for (const charge of managed.charges) {
          charge.undefer()
          if (!managed.exposed) charge.release()
        }
      },
    }
  }

  const createAudioSession = (
    rawOptions: AudioGrantOptions,
    onOpen?: (grant: AudioGrant) => void,
  ): AudioSession => {
    const validated = validateGrantOptions(rawOptions)
    const issued = new Map<number, AudioGrant>()
    let sessionDisposed = false
    const frozenOptions: AudioGrantOptions = Object.freeze({
      playback: validated.playback,
      capture: validated.capture,
      maxPlaybackStreams: validated.maxPlaybackStreams,
      maxCaptureStreams: validated.maxCaptureStreams,
      slotBytes: validated.slotBytes,
    })

    return {
      options: frozenOptions,
      mintGrant(imageId: number): AudioGrant {
        if (sessionDisposed || disposed) {
          throw new Error("Audio session is disposed")
        }
        const existing = issued.get(imageId)
        if (existing) return existing
        const minted = createGrant(frozenOptions)
        issued.set(imageId, minted)
        onOpen?.(minted)
        return minted
      },
      dispose(): void {
        if (sessionDisposed) return
        sessionDisposed = true
        for (const grant of Array.from(issued.values())) {
          grant.dispose()
        }
        issued.clear()
      },
    }
  }

  const resume = async (resumeOptions: AudioResumeOptions = {}): Promise<AudioContextStateName> => {
    if (disposed || mixerFaulted) {
      throw new Error("Audio owner is closed")
    }
    const timeoutMs = resumeOptions.timeoutMs ?? defaultResumeTimeoutMs
    const ctx = ensureContext()
    if (ctx.state === AudioContextStateName.RUNNING) {
      broadcastContextState(AudioContextStateCode.RUNNING)
      return AudioContextStateName.RUNNING
    }
    await withTimeout(
      ctx.resume(),
      timeoutMs,
      `AudioContext.resume() timed out after ${timeoutMs}ms`,
    )
    const nextCode = audioContextStateToCode(ctx.state)
    broadcastContextState(nextCode)
    return audioContextCodeToState(nextCode)
  }

  const suspend = (): void => {
    for (const grant of Array.from(grants.values())) {
      revokeGrant(grant)
    }
    captureCoordinator.dispose()
  }

  const shutdownWorklet = async (): Promise<void> => {
    if (!workletNode || mixerFaulted) return
    await new Promise<void>((resolve) => {
      const timer = scheduleTimeout(() => {
        pendingShutdownAck = undefined
        resolve()
      }, detachTimeoutMs)
      pendingShutdownAck = {
        resolve: () => resolve(),
        timer,
      }
      try {
        workletNode!.port.postMessage({ type: AudioWorkletMessageType.SHUTDOWN })
      } catch {
        cancelTimeout(timer)
        pendingShutdownAck = undefined
        resolve()
      }
    })
    try {
      workletNode.disconnect()
      workletNode.port.onmessage = null
      workletNode.onprocessorerror = null
      workletNode.port.close?.()
    } catch {
      /* Ignore disconnect errors during shutdown. */
    }
    workletNode = undefined
  }

  const dispose = async (): Promise<void> => {
    if (disposed) return
    disposed = true
    const liveGrants = Array.from(grants.values())
    suspend()
    await Promise.all(liveGrants.map((grant) => grant.retirePromise ?? grant.retiredReady))
    await shutdownWorklet()
    if (context) {
      const activeContext = context
      context = undefined
      activeContext.onstatechange = null
      await withTimeout(
        activeContext.close(),
        detachTimeoutMs,
        "AudioContext.close() timed out",
      ).catch(() => {})
    }
    contextStateCode = AudioContextStateCode.CLOSED
  }

  return {
    get state(): AudioContextStateName {
      if (disposed || mixerFaulted) return AudioContextStateName.CLOSED
      if (!context) return AudioContextStateName.UNINITIALIZED
      return audioContextCodeToState(audioContextStateToCode(context.state))
    },
    grant: createGrant,
    createAudioSession,
    resume,
    suspend,
    dispose,
  }
}
