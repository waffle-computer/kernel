import {
  createAudioOwner,
  type AudioContextLike,
  type AudioMediaSourceNodeLike,
  type AudioMediaStreamLike,
  type AudioMediaTrackLike,
  type AudioOwnerOptions,
  type AudioWorkletNodeLike,
} from "../../browser/audio/owner.js"
import {
  AUDIO_HEADER_BYTES,
  AudioContextStateName,
  type AudioDirection,
  AudioGuestMessageType,
  AudioHeaderWord,
  AudioOpenStatus,
  AudioSlotState,
  AudioWorkletMessageType,
  AudioWorkletReplyType,
  type AudioOwner,
  type AudioWorkletCommand,
  type AudioWorkletReply,
  type OwnedAudioGrant,
} from "../../browser/audio/protocol.js"
import { WaffleAudioMixerEngine } from "../../browser/audio/mixer-engine.js"
import type { RuntimeReservations } from "../../memory/reservations.js"

export interface FakeAudioHarness {
  readonly owner: AudioOwner
  readonly stats: {
    contextCreations: number
    addModuleCalls: number
    workletNodeCreations: number
    getUserMediaCalls: number
    sourceConnections: number
    sourceDisconnections: number
    stoppedTracks: number
    contextCloses: number
    attachCommandsSent: number
    detachCommandsSent: number
  }
  readonly engine: () => WaffleAudioMixerEngine | undefined
  readonly context: () => FakeAudioContext | undefined
  setIgnoreDetach(ignore: boolean): void
  setWithholdAttachAck(withhold: boolean): void
  setHoldWorkletReplies(hold: boolean): void
  flushNextWorkletReply(): boolean
  pendingWorkletReplyCount(): number
  triggerProcessorError(): void
  setContextState(state: AudioContextStateName): void
  renderQuantum(inputs?: readonly (readonly Float32Array[])[]): {
    readonly alive: boolean
    readonly outL: Float32Array
    readonly outR: Float32Array
  }
}

class FakeAudioContext implements AudioContextLike {
  state: string
  readonly sampleRate: number
  readonly baseLatency: number
  readonly outputLatency: number
  readonly destination = {}
  onstatechange: (() => void) | null = null
  hangResume = false
  readonly audioWorklet: { addModule(url: string): Promise<void> }

  constructor(
    private readonly onAddModule: () => void,
    private readonly onSourceCreated: (stream: AudioMediaStreamLike) => AudioMediaSourceNodeLike,
    private readonly onClose: () => void,
    initialState: string,
    sampleRate: number,
  ) {
    this.state = initialState
    this.sampleRate = sampleRate
    this.baseLatency = 0.01
    this.outputLatency = 0.012
    this.audioWorklet = {
      addModule: async () => {
        this.onAddModule()
        await Promise.resolve()
      },
    }
  }

  async resume(): Promise<void> {
    if (this.hangResume) {
      return new Promise<void>(() => {})
    }
    this.state = AudioContextStateName.RUNNING
    this.onstatechange?.()
  }

  async close(): Promise<void> {
    this.state = AudioContextStateName.CLOSED
    this.onClose()
    this.onstatechange?.()
  }

  createMediaStreamSource(stream: AudioMediaStreamLike): AudioMediaSourceNodeLike {
    return this.onSourceCreated(stream)
  }
}

export interface FakeAudioHarnessOptions {
  readonly reservations?: RuntimeReservations
  readonly assertLive?: () => void
  readonly initialState?: AudioContextStateName
  readonly sampleRate?: number
  readonly hangResume?: boolean
  readonly getUserMedia?: (constraints: MediaStreamConstraints) => Promise<AudioMediaStreamLike>
  readonly onSourceConnected?: () => void
  readonly detachTimeoutMs?: number
  readonly reuseLockTimeoutMs?: number
  readonly resumeTimeoutMs?: number
}

export function createFakeTrack(onStop: () => void): AudioMediaTrackLike {
  let stopped = false
  return {
    onended: null,
    stop() {
      if (stopped) return
      stopped = true
      onStop()
    },
  }
}

export function createFakeAudioHarness(options: FakeAudioHarnessOptions = {}): FakeAudioHarness {
  const stats = {
    contextCreations: 0,
    addModuleCalls: 0,
    workletNodeCreations: 0,
    getUserMediaCalls: 0,
    sourceConnections: 0,
    sourceDisconnections: 0,
    stoppedTracks: 0,
    contextCloses: 0,
    attachCommandsSent: 0,
    detachCommandsSent: 0,
  }

  let currentContext: FakeAudioContext | undefined
  let currentNode: AudioWorkletNodeLike | undefined
  let currentEngine: WaffleAudioMixerEngine | undefined
  let ignoreDetach = false
  let withholdAttachAck = false
  let holdReplies = false
  const heldReplies: AudioWorkletReply[] = []

  const defaultMedia = async (): Promise<AudioMediaStreamLike> => {
    stats.getUserMediaCalls++
    const track = createFakeTrack(() => {
      stats.stoppedTracks++
    })
    return { getAudioTracks: () => [track] }
  }

  const getUserMedia = options.getUserMedia
    ? async (constraints: MediaStreamConstraints): Promise<AudioMediaStreamLike> => {
        stats.getUserMediaCalls++
        return options.getUserMedia!(constraints)
      }
    : defaultMedia

  const ownerOptions: AudioOwnerOptions = {
    reservations: options.reservations,
    assertLive: options.assertLive,
    detachTimeoutMs: options.detachTimeoutMs ?? 200,
    reuseLockTimeoutMs: options.reuseLockTimeoutMs ?? 500,
    resumeTimeoutMs: options.resumeTimeoutMs ?? 150,
    createContext: () => {
      stats.contextCreations++
      const ctx = new FakeAudioContext(
        () => {
          stats.addModuleCalls++
        },
        () => ({
          connect() {
            stats.sourceConnections++
            options.onSourceConnected?.()
          },
          disconnect() {
            stats.sourceDisconnections++
          },
        }),
        () => {
          stats.contextCloses++
        },
        options.initialState ?? AudioContextStateName.RUNNING,
        options.sampleRate ?? 48_000,
      )
      ctx.hangResume = options.hangResume ?? false
      currentContext = ctx
      return ctx
    },
    createWorkletNode: () => {
      stats.workletNodeCreations++
      const node: AudioWorkletNodeLike = {
        onprocessorerror: null,
        connect() {},
        disconnect() {},
        port: {
          onmessage: null,
          postMessage(command: AudioWorkletCommand) {
            if (command.type === AudioWorkletMessageType.ATTACH) stats.attachCommandsSent++
            if (command.type === AudioWorkletMessageType.DETACH) stats.detachCommandsSent++
            if (ignoreDetach && command.type === AudioWorkletMessageType.DETACH) return
            queueMicrotask(() => {
              currentEngine?.handleCommand(command)
            })
          },
          close() {},
        },
      }
      currentEngine = new WaffleAudioMixerEngine((reply) => {
        if (withholdAttachAck && reply.type === AudioWorkletReplyType.ATTACH_ACK) return
        if (holdReplies) {
          heldReplies.push(reply)
          return
        }
        queueMicrotask(() => {
          node.port.onmessage?.({ data: reply })
        })
      })
      currentNode = node
      return node
    },
    getUserMedia,
  }

  const owner = createAudioOwner(ownerOptions)

  return {
    owner,
    stats,
    engine: () => currentEngine,
    context: () => currentContext,
    setIgnoreDetach(ignore: boolean) {
      ignoreDetach = ignore
    },
    setWithholdAttachAck(withhold: boolean) {
      withholdAttachAck = withhold
    },
    setHoldWorkletReplies(hold: boolean) {
      holdReplies = hold
    },
    flushNextWorkletReply(): boolean {
      const next = heldReplies.shift()
      if (!next) return false
      currentNode?.port.onmessage?.({ data: next })
      return true
    },
    pendingWorkletReplyCount(): number {
      return heldReplies.length
    },
    triggerProcessorError() {
      currentNode?.onprocessorerror?.(new Event("processorerror"))
    },
    setContextState(state: AudioContextStateName) {
      if (!currentContext) return
      currentContext.state = state
      currentContext.onstatechange?.()
    },
    renderQuantum(inputs: readonly (readonly Float32Array[])[] = []) {
      const outL = new Float32Array(128)
      const outR = new Float32Array(128)
      const alive = currentEngine ? currentEngine.process(inputs, [[outL, outR]]) : false
      return { alive, outL, outR }
    },
  }
}

export async function waitUntil(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = performance.now() + timeoutMs
  while (!predicate()) {
    if (performance.now() > deadline) {
      throw new Error("Timed out waiting for audio harness condition")
    }
    await Bun.sleep(2)
  }
}

/** Opens a stream as a guest would, without blocking this thread, and returns its status. */
export async function openSlotThroughPort(
  grant: OwnedAudioGrant,
  slotIndex: number,
  direction: AudioDirection,
  channels = 2,
): Promise<number> {
  const slot = grant.connection.slots[slotIndex]!
  const header = new Int32Array(slot.buffer, 0, AUDIO_HEADER_BYTES / 4)
  const generation = Atomics.load(header, AudioHeaderWord.GENERATION)
  Atomics.store(header, AudioHeaderWord.OPEN_STATUS, AudioOpenStatus.PENDING)
  Atomics.store(header, AudioHeaderWord.SLOT_STATE, AudioSlotState.OPENING)
  grant.connection.port.postMessage({
    type: AudioGuestMessageType.OPEN,
    slotIndex,
    generation,
    direction,
    channels,
    sampleRate: 48_000,
    ringFrames: 0,
    flags: 0,
  })
  await waitUntil(
    () => Atomics.load(header, AudioHeaderWord.OPEN_STATUS) !== AudioOpenStatus.PENDING,
  )
  return Atomics.load(header, AudioHeaderWord.OPEN_STATUS)
}
