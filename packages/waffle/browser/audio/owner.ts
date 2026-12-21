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
  type RuntimeAudio,
} from "./protocol.js"
import { AudioPcmRing, initializeAudioSlotBuffer } from "./ring.js"

export type {
  AudioContextStateName,
  AudioGrant,
  AudioGrantOptions,
  AudioOwner,
  AudioResumeOptions,
  AudioSession,
  RuntimeAudio,
} from "./protocol.js"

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
  readonly workletUrl?: string | URL
  readonly assertLive?: () => void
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

interface SlotDetachInFlight {
  readonly generation: number
  readonly promise: Promise<boolean>
}

interface SlotCaptureConsumer {
  readonly generation: number
  readonly key: string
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
  detachInFlight: SlotDetachInFlight | undefined
  recyclingGeneration: number | undefined
  captureConsumer: SlotCaptureConsumer | undefined
  pendingCancelGenerations: Set<number>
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
  onRevoke: (() => void) | undefined
  initialClaimed: boolean
  exposed: boolean
  chargesSettled: boolean
  revoked: boolean
  retiredSettled: boolean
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
const DEFAULT_WORKLET_TS = "./worklet.ts"
const DEFAULT_WORKLET_JS = "./worklet.js"

function defaultWorkletUrl(): string {
  const specifier = import.meta.url.endsWith(".js") ? DEFAULT_WORKLET_JS : DEFAULT_WORKLET_TS
  return new URL(specifier, import.meta.url).href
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

/** Atomically publish the first terminal open result (`PENDING -> status`); never overwrites an earlier fault. */
function settleOpenStatus(header: Int32Array, status: number): boolean {
  const previous = atomicsCompareExchange(
    header,
    AudioHeaderWord.OPEN_STATUS,
    AudioOpenStatus.PENDING,
    status,
  )
  if (previous !== AudioOpenStatus.PENDING) return false
  atomicsNotify(header, AudioHeaderWord.OPEN_STATUS)
  return true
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

interface CaptureWaiter {
  readonly resolve: (stream: AudioMediaStreamLike | undefined) => void
  readonly reject: (error: unknown) => void
}

/**
 * Shared microphone capture coordinator. Coalesces concurrent `getUserMedia()` calls onto ONE
 * prompt continuation backed by removable per-consumer waiters so cancelled or revoked grants
 * retain zero closures on an unanswered prompt, and stops every `MediaStreamTrack` as soon as
 * the last live capture consumer leaves.
 */
class CaptureCoordinator {
  private readonly consumers = new Set<string>()
  private readonly waiters = new Map<string, CaptureWaiter>()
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
    const stream = await this.waitForStream(consumerKey)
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
    const waiter = this.waiters.get(consumerKey)
    if (waiter) {
      this.waiters.delete(consumerKey)
      waiter.resolve(undefined)
    }
    if (!this.consumers.delete(consumerKey)) return
    this.stopIfUnused()
  }

  dispose(): void {
    this.disposed = true
    this.consumers.clear()
    const pendingWaiters = Array.from(this.waiters.values())
    this.waiters.clear()
    for (const waiter of pendingWaiters) waiter.resolve(undefined)
    this.stopActiveStream()
  }

  private waitForStream(consumerKey: string): Promise<AudioMediaStreamLike | undefined> {
    if (this.stream) return Promise.resolve(this.stream)
    this.startPendingStream()
    return new Promise<AudioMediaStreamLike | undefined>((resolve, reject) => {
      this.waiters.set(consumerKey, { resolve, reject })
    })
  }

  private startPendingStream(): void {
    if (this.pendingStream) return
    const pending = this.getUserMedia(CAPTURE_CONSTRAINTS)
    this.pendingStream = pending
    pending.then(
      (resolved) => {
        if (this.pendingStream === pending) this.pendingStream = undefined
        const pendingWaiters = Array.from(this.waiters.values())
        this.waiters.clear()
        if (this.disposed || this.consumers.size === 0) {
          stopMediaStreamTracks(resolved)
          for (const waiter of pendingWaiters) waiter.resolve(undefined)
          return
        }
        this.stream = resolved
        for (const waiter of pendingWaiters) waiter.resolve(resolved)
      },
      (error: unknown) => {
        if (this.pendingStream === pending) this.pendingStream = undefined
        const pendingWaiters = Array.from(this.waiters.values())
        this.waiters.clear()
        for (const waiter of pendingWaiters) waiter.reject(error)
      },
    )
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

function openFailureErrno(mixerFaulted: boolean, attached: boolean): number {
  if (mixerFaulted || !attached) return AUDIO_ERRNO.IO
  return AUDIO_ERRNO.PIPE
}

function markSlotMixerFaulted(header: Int32Array): void {
  atomicsStore(header, AudioHeaderWord.WORKLET_STATE, AudioWorkletSlotState.FAULTED)
  atomicsStore(header, AudioHeaderWord.CONTEXT_STATE, AudioContextStateCode.CLOSED)
  atomicsCompareExchange(
    header,
    AudioHeaderWord.TERMINAL_ERRNO,
    AudioAtomicValue.ZERO,
    AUDIO_ERRNO.IO,
  )
  settleOpenStatus(header, AUDIO_ERRNO.IO)
  bumpSlotWake(header)
}

function markGrantServiceUnproven(grant: ManagedGrant): void {
  if (!grant.retiredSettled) grant.serviceProven = false
}

/**
 * Create the lazy page-owned Web Audio service (`AudioOwner`).
 * Manages one shared `AudioContext`, one shared `WaffleAudioMixerProcessor` worklet node,
 * one `CaptureCoordinator`, and per-image directional grants charged to the page ledger.
 */
export function createAudioOwner(options: AudioOwnerOptions = {}): AudioOwner {
  const reservations = options.reservations
  const workletUrl =
    options.workletUrl !== undefined ? String(options.workletUrl) : defaultWorkletUrl()
  const assertLiveOption = options.assertLive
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
  let retained = false
  let contextStateCode: AudioContextStateCode = AudioContextStateCode.UNINITIALIZED

  const checkLive = (): void => {
    assertLiveOption?.()
    if (disposed) throw new Error("Audio owner is disposed")
  }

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
      atomicsStore(grant.revocation, AudioRevocationCell.MIXER_FAULT, AudioRevocationCell.REVOKED)
      atomicsNotify(grant.revocation, AudioRevocationCell.MIXER_FAULT)
      for (const slot of grant.slots) {
        if (slot.attachedGeneration !== undefined) {
          slot.detachFailed = true
          retained = true
          markGrantServiceUnproven(grant)
        }
        markSlotMixerFaulted(slot.header)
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

  const ensureWorkletDetached = (
    grant: ManagedGrant,
    slot: ManagedSlot,
    generation: number,
  ): Promise<boolean> => {
    if (slot.detachInFlight?.generation === generation) {
      return slot.detachInFlight.promise
    }
    if (slot.attachedGeneration !== generation) {
      return Promise.resolve(!slot.detachFailed)
    }
    const promise = sendWorkletDetach(slot, generation).then((detached) => {
      if (slot.detachInFlight?.generation === generation) {
        slot.detachInFlight = undefined
      }
      if (detached) {
        if (slot.attachedGeneration === generation) slot.attachedGeneration = undefined
        return true
      }
      slot.detachFailed = true
      retained = true
      markGrantServiceUnproven(grant)
      atomicsStore(slot.header, AudioHeaderWord.SLOT_STATE, AudioSlotState.RETIRED)
      bumpSlotWake(slot.header)
      return false
    })
    slot.detachInFlight = { generation, promise }
    return promise
  }

  const releaseSlotCapture = (slot: ManagedSlot, expectedGeneration?: number): void => {
    const active = slot.captureConsumer
    if (!active) return
    if (expectedGeneration !== undefined && active.generation !== expectedGeneration) return
    slot.captureConsumer = undefined
    captureCoordinator.release(active.key)
  }

  const transitionOpenToClosingForCancel = async (
    slot: ManagedSlot,
    generation: number,
  ): Promise<boolean> => {
    const locked = await acquireGuestLockAsync(slot.header, reuseLockTimeoutMs)
    if (!locked) {
      atomicsStore(slot.header, AudioHeaderWord.SLOT_STATE, AudioSlotState.RETIRED)
      bumpSlotWake(slot.header)
      return false
    }
    try {
      const currentGen = atomicsLoad(slot.header, AudioHeaderWord.GENERATION)
      const currentState = atomicsLoad(slot.header, AudioHeaderWord.SLOT_STATE)
      if (currentGen !== generation) return false
      if (currentState === AudioSlotState.OPEN) {
        atomicsStore(slot.header, AudioHeaderWord.SLOT_STATE, AudioSlotState.CLOSING)
        atomicsCompareExchange(
          slot.header,
          AudioHeaderWord.TERMINAL_ERRNO,
          AudioAtomicValue.ZERO,
          AUDIO_ERRNO.PIPE,
        )
        bumpSlotWake(slot.header)
        return true
      }
      return currentState === AudioSlotState.CLOSING || currentState === AudioSlotState.OPENING
    } finally {
      slot.ring.unlockGuest()
    }
  }

  const recycleSlotAfterDetach = async (
    grant: ManagedGrant,
    slot: ManagedSlot,
    generation: number,
  ): Promise<void> => {
    if (grant.revoked || disposed || slot.detachFailed) return
    const currentGen = atomicsLoad(slot.header, AudioHeaderWord.GENERATION)
    const currentState = atomicsLoad(slot.header, AudioHeaderWord.SLOT_STATE)
    if (currentGen !== generation) return
    if (currentState === AudioSlotState.OPEN) {
      const moved = await transitionOpenToClosingForCancel(slot, generation)
      if (!moved) return
    }
    const drained = await waitForInFlightZero(
      slot.header,
      () =>
        grant.revoked ||
        disposed ||
        atomicsLoad(slot.header, AudioHeaderWord.GENERATION) !== generation,
      reuseLockTimeoutMs,
    )
    if (!drained || grant.revoked || disposed) return
    if (atomicsLoad(slot.header, AudioHeaderWord.GENERATION) !== generation) return

    // Slot is detached and unpinned (CLOSING or cancelled OPENING): bulk-zero PCM outside guestLock.
    slot.ring.clearPcmBytes()

    const locked = await acquireGuestLockAsync(slot.header, reuseLockTimeoutMs)
    if (!locked) {
      atomicsStore(slot.header, AudioHeaderWord.SLOT_STATE, AudioSlotState.RETIRED)
      bumpSlotWake(slot.header)
      return
    }
    try {
      const lockedGen = atomicsLoad(slot.header, AudioHeaderWord.GENERATION)
      const lockedState = atomicsLoad(slot.header, AudioHeaderWord.SLOT_STATE)
      const cancelledOpening =
        lockedState === AudioSlotState.OPENING && slot.pendingCancelGenerations.has(generation)
      if (
        lockedGen !== generation ||
        (lockedState !== AudioSlotState.CLOSING && !cancelledOpening)
      ) {
        return
      }
      slot.pendingCancelGenerations.delete(generation)
      if (grant.revoked || disposed || generation >= AUDIO_LIMITS.maxGeneration) {
        atomicsStore(slot.header, AudioHeaderWord.SLOT_STATE, AudioSlotState.RETIRED)
        bumpSlotWake(slot.header)
        return
      }
      slot.ring.resetHeaderForReuse(generation + 1, contextStateCode)
    } finally {
      slot.ring.unlockGuest()
    }
  }

  const detachSlotForClose = async (
    grant: ManagedGrant,
    slot: ManagedSlot,
    generation: number,
  ): Promise<void> => {
    if (slot.recyclingGeneration === generation) return
    slot.recyclingGeneration = generation
    try {
      releaseSlotCapture(slot, generation)
      const detached = await ensureWorkletDetached(grant, slot, generation)
      if (!detached) return
      await recycleSlotAfterDetach(grant, slot, generation)
    } finally {
      if (slot.recyclingGeneration === generation) slot.recyclingGeneration = undefined
    }
  }

  const reconcilePendingSlotTransitions = (grant: ManagedGrant): void => {
    if (grant.revoked || disposed) return
    for (const slot of grant.slots) {
      const state = atomicsLoad(slot.header, AudioHeaderWord.SLOT_STATE)
      const gen = atomicsLoad(slot.header, AudioHeaderWord.GENERATION)
      if (state === AudioSlotState.CLOSING) {
        void detachSlotForClose(grant, slot, gen)
      } else if (state === AudioSlotState.OPENING && slot.pendingCancelGenerations.has(gen)) {
        void detachSlotForClose(grant, slot, gen)
      }
    }
  }

  const validateOpenGeometry = (slot: ManagedSlot, msg: AudioOpenMessage): number | undefined => {
    if (
      msg.channels < AUDIO_MIN_CHANNELS ||
      msg.channels > AUDIO_MAX_CHANNELS ||
      (msg.flags & ~VALID_OPEN_FLAGS_MASK) !== 0
    ) {
      return undefined
    }
    const capacityFrames = resolveCapacityFrames(
      slot.slotBytes,
      msg.channels,
      msg.ringFrames,
      quantumFrames,
    )
    return capacityFrames > 0 ? capacityFrames : undefined
  }

  const writeNegotiatedGeometry = (
    slot: ManagedSlot,
    sampleRate: number,
    channels: number,
    capacityFrames: number,
  ): void => {
    const baseLatency = typeof context!.baseLatency === "number" ? context!.baseLatency : 0
    const prefillFrames = computePrefillFrames(
      sampleRate,
      baseLatency,
      capacityFrames,
      quantumFrames,
    )
    atomicsStore(slot.header, AudioHeaderWord.SAMPLE_RATE, sampleRate | 0)
    atomicsStore(slot.header, AudioHeaderWord.CHANNELS, channels | 0)
    atomicsStore(slot.header, AudioHeaderWord.CAPACITY_FRAMES, capacityFrames | 0)
    atomicsStore(slot.header, AudioHeaderWord.QUANTUM_FRAMES, quantumFrames | 0)
    atomicsStore(slot.header, AudioHeaderWord.PREFILL_FRAMES, prefillFrames | 0)
    atomicsStore(slot.header, AudioHeaderWord.CONTEXT_STATE, contextStateCode)
    atomicsStore(slot.header, AudioHeaderWord.OUTPUT_LATENCY_US, currentOutputLatencyUs())
  }

  const publishOpenUnderLock = async (
    slot: ManagedSlot,
    isStillLive: () => boolean,
  ): Promise<boolean> => {
    const locked = await acquireGuestLockAsync(slot.header, reuseLockTimeoutMs)
    if (!locked) return false
    try {
      if (!isStillLive()) return false
      atomicsStore(slot.header, AudioHeaderWord.SLOT_STATE, AudioSlotState.OPEN)
      if (settleOpenStatus(slot.header, AudioOpenStatus.READY)) return true
      // A lock-free fault, revoke, or cancel settled OPEN_STATUS first; revert before unlocking.
      atomicsStore(slot.header, AudioHeaderWord.SLOT_STATE, AudioSlotState.CLOSING)
      return false
    } finally {
      slot.ring.unlockGuest()
    }
  }

  const resetDetachedFailedOpenRing = async (
    slot: ManagedSlot,
    generation: number,
  ): Promise<boolean> => {
    if (atomicsLoad(slot.header, AudioHeaderWord.GENERATION) !== generation) return false
    // Worklet is detached and guest is still parked in open(); bulk-zero PCM outside guestLock.
    slot.ring.clearPcmBytes()
    const locked = await acquireGuestLockAsync(slot.header, reuseLockTimeoutMs)
    if (!locked) {
      atomicsStore(slot.header, AudioHeaderWord.SLOT_STATE, AudioSlotState.RETIRED)
      bumpSlotWake(slot.header)
      return false
    }
    try {
      if (atomicsLoad(slot.header, AudioHeaderWord.GENERATION) !== generation) return false
      slot.ring.resetRingCounters()
      return true
    } finally {
      slot.ring.unlockGuest()
    }
  }

  const acquireSlotCapture = async (
    grant: ManagedGrant,
    slot: ManagedSlot,
    generation: number,
    isStillLive: () => boolean,
  ): Promise<number> => {
    const consumerKey = `${grant.id}:${slot.slotIndex}:${generation}`
    slot.captureConsumer = { generation, key: consumerKey }
    try {
      const acquired = await captureCoordinator.acquire(consumerKey, isStillLive, () =>
        context && workletNode && !mixerFaulted && !disposed
          ? { context, node: workletNode }
          : undefined,
      )
      if (!acquired || !isStillLive()) {
        return grant.revoked || disposed ? AUDIO_ERRNO.PIPE : AUDIO_ERRNO.ACCES
      }
      return AUDIO_ERRNO.OK
    } catch (error) {
      return captureErrorErrno(error)
    }
  }

  const handleOpenMessage = async (grant: ManagedGrant, msg: AudioOpenMessage): Promise<void> => {
    const slot = grant.slots[msg.slotIndex]
    if (!slot || slot.direction !== msg.direction) return
    const generation = msg.generation

    const matchesCurrentOpen = (): boolean =>
      atomicsLoad(slot.header, AudioHeaderWord.GENERATION) === generation &&
      atomicsLoad(slot.header, AudioHeaderWord.SLOT_STATE) === AudioSlotState.OPENING

    if (mixerFaulted || grant.revoked || disposed) {
      if (matchesCurrentOpen()) {
        settleOpenStatus(slot.header, mixerFaulted ? AUDIO_ERRNO.IO : AUDIO_ERRNO.PIPE)
      }
      return
    }

    const isStillLive = (): boolean =>
      !grant.revoked &&
      !disposed &&
      !mixerFaulted &&
      !slot.pendingCancelGenerations.has(generation) &&
      matchesCurrentOpen()

    if (!isStillLive()) return

    const finishOpenFailure = async (errno: number): Promise<void> => {
      releaseSlotCapture(slot, generation)
      const cancelled = slot.pendingCancelGenerations.has(generation)
      if (slot.attachedGeneration === generation) {
        const detached = await ensureWorkletDetached(grant, slot, generation)
        if (detached) await resetDetachedFailedOpenRing(slot, generation)
      }
      if (atomicsLoad(slot.header, AudioHeaderWord.GENERATION) !== generation) return
      const state = atomicsLoad(slot.header, AudioHeaderWord.SLOT_STATE)
      if (
        state === AudioSlotState.OPENING ||
        state === AudioSlotState.CLOSING ||
        state === AudioSlotState.RETIRED
      ) {
        settleOpenStatus(slot.header, cancelled ? AUDIO_ERRNO.INTR : errno)
      }
      if (cancelled) await detachSlotForClose(grant, slot, generation)
    }

    const capacityFrames = validateOpenGeometry(slot, msg)
    if (capacityFrames === undefined) {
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
      const captureErr = await acquireSlotCapture(grant, slot, generation, isStillLive)
      if (captureErr !== AUDIO_ERRNO.OK) {
        await finishOpenFailure(captureErr)
        return
      }
    }

    // Recheck liveness synchronously immediately after outer awaits before mutating geometry or posting ATTACH.
    if (!isStillLive()) {
      await finishOpenFailure(mixerFaulted ? AUDIO_ERRNO.IO : AUDIO_ERRNO.PIPE)
      return
    }

    writeNegotiatedGeometry(slot, sampleRate, msg.channels, capacityFrames)
    // Keep attachedGeneration outstanding until proven detached via DETACH_ACK.
    slot.attachedGeneration = generation
    const attached = await sendWorkletAttach(slot, generation)
    if (!attached || !isStillLive()) {
      await finishOpenFailure(openFailureErrno(mixerFaulted, attached))
      return
    }

    const published = await publishOpenUnderLock(slot, isStillLive)
    if (!published) {
      await finishOpenFailure(isStillLive() ? AUDIO_ERRNO.IO : AUDIO_ERRNO.INTR)
    }
  }

  const handleCancelOpenMessage = (
    grant: ManagedGrant,
    slotIndex: number,
    generation: number,
  ): void => {
    const slot = grant.slots[slotIndex]
    if (!slot) return
    slot.pendingCancelGenerations.add(generation)
    releaseSlotCapture(slot, generation)
    if (atomicsLoad(slot.header, AudioHeaderWord.GENERATION) === generation) {
      atomicsCompareExchange(
        slot.header,
        AudioHeaderWord.OPEN_STATUS,
        AudioOpenStatus.PENDING,
        AUDIO_ERRNO.INTR,
      )
      atomicsNotify(slot.header, AudioHeaderWord.OPEN_STATUS)
    }
    void detachSlotForClose(grant, slot, generation)
  }

  const handleCloseMessage = (grant: ManagedGrant, slotIndex: number, generation: number): void => {
    const slot = grant.slots[slotIndex]
    if (!slot) return
    void detachSlotForClose(grant, slot, generation)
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
      reconcilePendingSlotTransitions(grant)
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
    const onRevoke = grant.onRevoke
    grant.onRevoke = undefined
    onRevoke?.()
    activePlaybackQuota -= grant.options.maxPlaybackStreams
    activeCaptureQuota -= grant.options.maxCaptureStreams
    atomicsStore(grant.revocation, AudioRevocationCell.FLAG, AudioRevocationCell.REVOKED)
    atomicsNotify(grant.revocation, AudioRevocationCell.FLAG)

    for (const port of Array.from(grant.pagePorts)) {
      port.onmessage = null
      port.close()
    }
    grant.pagePorts.clear()

    const detachPromises: Promise<boolean>[] = []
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
        detachPromises.push(ensureWorkletDetached(grant, slot, slot.attachedGeneration))
      }
    }

    grant.retirePromise = Promise.all(detachPromises).then(() => {
      grant.retiredSettled = true
      grants.delete(grant.id)
      grant.resolveRetired?.()
    })
  }

  const createGrantInternal = (
    rawOptions: AudioGrantOptions,
    onRevoke?: () => void,
  ): AudioGrant => {
    checkLive()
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
          if (mixerFaulted) markSlotMixerFaulted(ring.header)
          managedSlots.push({
            slotKey: nextSlotKey++,
            slotIndex,
            direction,
            slotBytes: validated.slotBytes,
            buffer,
            ring,
            header: ring.header,
            attachedGeneration: undefined,
            detachInFlight: undefined,
            recyclingGeneration: undefined,
            captureConsumer: undefined,
            pendingCancelGenerations: new Set(),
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
    if (mixerFaulted) {
      atomicsStore(revocation, AudioRevocationCell.MIXER_FAULT, AudioRevocationCell.REVOKED)
    }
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
      onRevoke,
      initialClaimed: false,
      exposed: false,
      chargesSettled: false,
      revoked: false,
      retiredSettled: false,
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

  const createGrant = (rawOptions: AudioGrantOptions): AudioGrant => createGrantInternal(rawOptions)

  const createAudioSession = (
    rawOptions: AudioGrantOptions,
    onOpen?: (grant: AudioGrant) => void,
  ): AudioSession => {
    checkLive()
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
        if (sessionDisposed) {
          throw new Error("Audio session is disposed")
        }
        checkLive()
        const existing = issued.get(imageId)
        if (existing) return existing
        let mintedRef: AudioGrant | undefined
        const removeIssued = (): void => {
          if (mintedRef && issued.get(imageId) === mintedRef) {
            issued.delete(imageId)
          }
        }
        const minted = createGrantInternal(frozenOptions, removeIssued)
        mintedRef = minted
        issued.set(imageId, minted)
        void minted.retired().then(removeIssued)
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
    checkLive()
    if (mixerFaulted) {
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
    const acknowledged = await new Promise<boolean>((resolve) => {
      const timer = scheduleTimeout(() => {
        pendingShutdownAck = undefined
        resolve(false)
      }, detachTimeoutMs)
      pendingShutdownAck = {
        resolve,
        timer,
      }
      try {
        workletNode!.port.postMessage({ type: AudioWorkletMessageType.SHUTDOWN })
      } catch {
        cancelTimeout(timer)
        pendingShutdownAck = undefined
        resolve(false)
      }
    })
    if (!acknowledged) retained = true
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

  const readState = (): AudioContextStateName => {
    if (disposed || mixerFaulted) return AudioContextStateName.CLOSED
    if (!context) return AudioContextStateName.UNINITIALIZED
    return audioContextCodeToState(audioContextStateToCode(context.state))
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
      ).catch(() => {
        retained = true
      })
    }
    contextStateCode = AudioContextStateCode.CLOSED
  }

  const audio: RuntimeAudio = Object.freeze({
    get state(): AudioContextStateName {
      return readState()
    },
    grant: createGrant,
    createAudioSession,
    resume,
  })

  return {
    audio,
    get state(): AudioContextStateName {
      return readState()
    },
    grant: createGrant,
    createAudioSession,
    resume,
    retained: () => retained,
    suspend,
    dispose,
  }
}
