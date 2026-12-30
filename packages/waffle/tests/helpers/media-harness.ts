import { OpenClaim, OpenControl, OpenStatus } from "../../browser/display/protocol.js"
import { attachServiceAccess } from "../../browser/display/service-readers.js"
import type {
  AudioDataLike,
  EncodedChunkLike,
  EncodedChunkMetadataLike,
  MediaCodecEnvironment,
  MediaPlaneLayout,
  MediaRect,
  NativeCodecLike,
  VideoFrameLike,
} from "../../browser/media/codecs.js"
import type { PartitionedMediaCredit } from "../../browser/media/credit.js"
import {
  createMediaGuest,
  type MediaGuest,
  type MediaSignalHooks,
} from "../../browser/media/guest.js"
import { createMediaOwner, type MediaWorkerLike } from "../../browser/media/owner.js"
import {
  MEDIA_ARENA_LAYOUT,
  MediaServiceMessageType,
  type MediaArenaHandle,
  type MediaCommandOpcode,
  type MediaConnection,
} from "../../browser/media/protocol.js"
import {
  MediaService,
  type MediaServiceReply,
  type MediaServiceRequest,
} from "../../browser/media/service.js"
import {
  decodeMediaReplies,
  encodeMediaCommand,
  type DecodedMediaReply,
} from "../../browser/media/wire.js"

interface Deferred<T> {
  readonly promise: Promise<T>
  readonly resolve: (value: T) => void
  readonly reject: (reason?: unknown) => void
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

interface FakeCodecInstance extends NativeCodecLike {
  readonly kind: "vdec" | "venc" | "adec" | "aenc"
  readonly emitOutput: (output: unknown, metadata?: EncodedChunkMetadataLike) => void
  readonly emitError: (error: unknown) => void
  decodeCalls: number
  encodeCalls: number
  queueSize: number
  closed: boolean
  configuredConfig: Record<string, unknown> | undefined
  pendingFlush: Deferred<void> | undefined
  triggerDequeue(): void
}

interface FakeCopyGate {
  readonly destination: Uint8Array
  readonly rect: MediaRect | undefined
  readonly resolve: (layout?: readonly MediaPlaneLayout[]) => void
  readonly reject: (reason?: unknown) => void
}

export interface FakeCodecController {
  readonly env: MediaCodecEnvironment
  readonly decoders: FakeCodecInstance[]
  readonly encoders: FakeCodecInstance[]
  readonly audioDecoders: FakeCodecInstance[]
  readonly audioEncoders: FakeCodecInstance[]
  readonly pendingCopies: FakeCopyGate[]
  readonly pendingProbes: Deferred<{ supported: boolean }>[]
  allocatedFrames: number
  closedFrames: number
  allocatedAudioData: number
  closedAudioData: number
  allocatedCodecs: number
  closedCodecs: number
  deferCopyTo: boolean
  deferProbe: boolean
  deferFlush: boolean
  probeSupported: boolean
  autoDecodeMode: "immediate-1" | "manual" | "zero-output" | "burst-2" | "null-format"
  autoEncodeChunkBytes: number
  autoEncodeMode: "immediate" | "manual"
  throwOnConfigure: boolean
  makeFrame(options?: {
    format?: string | null
    width?: number
    height?: number
    fill?: number
    timestamp?: number
  }): VideoFrameLike
  makeAudioData(options?: {
    format?: string | null
    frames?: number
    channels?: number
    sampleRate?: number
    fill?: number
  }): AudioDataLike
  makeEncodedChunk(bytes: Uint8Array, type?: "key" | "delta", timestamp?: number): EncodedChunkLike
}

export function createFakeCodecController(): FakeCodecController {
  const decoders: FakeCodecInstance[] = []
  const encoders: FakeCodecInstance[] = []
  const audioDecoders: FakeCodecInstance[] = []
  const audioEncoders: FakeCodecInstance[] = []
  const pendingCopies: FakeCopyGate[] = []
  const pendingProbes: Deferred<{ supported: boolean }>[] = []

  const controller: FakeCodecController = {
    env: {},
    decoders,
    encoders,
    audioDecoders,
    audioEncoders,
    pendingCopies,
    pendingProbes,
    allocatedFrames: 0,
    closedFrames: 0,
    allocatedAudioData: 0,
    closedAudioData: 0,
    allocatedCodecs: 0,
    closedCodecs: 0,
    deferCopyTo: false,
    deferProbe: false,
    deferFlush: false,
    probeSupported: true,
    autoDecodeMode: "immediate-1",
    autoEncodeChunkBytes: 64,
    autoEncodeMode: "immediate",
    throwOnConfigure: false,
    makeFrame(opts = {}) {
      const format = opts.format === undefined ? "I420" : opts.format
      const width = opts.width ?? 16
      const height = opts.height ?? 16
      const fill = opts.fill ?? 0x5a
      const timestamp = opts.timestamp ?? 0
      controller.allocatedFrames++
      let closed = false
      const frame: VideoFrameLike = {
        format,
        codedWidth: width,
        codedHeight: height,
        visibleRect: { x: 0, y: 0, width, height },
        timestamp,
        duration: 16_666,
        allocationSize(copyOpts) {
          const w = copyOpts?.rect ? copyOpts.rect.width : width
          const h = copyOpts?.rect ? copyOpts.rect.height : height
          if (format === "RGBA" || format === "BGRA" || format === "RGBX" || format === "BGRX")
            return w * h * 4
          return Math.ceil((w * h * 3) / 2)
        },
        copyTo(destination, copyOpts) {
          const size = frame.allocationSize(copyOpts)
          const layout: MediaPlaneLayout[] = [{ offset: 0, stride: width }]
          if (!controller.deferCopyTo) {
            destination.fill(fill, 0, Math.min(size, destination.byteLength))
            return Promise.resolve(layout)
          }
          const deferred = createDeferred<readonly MediaPlaneLayout[]>()
          pendingCopies.push({
            destination,
            rect: copyOpts?.rect,
            resolve(customLayout) {
              destination.fill(fill, 0, Math.min(size, destination.byteLength))
              deferred.resolve(customLayout ?? layout)
            },
            reject(reason) {
              deferred.reject(reason ?? new Error("copyTo failed"))
            },
          })
          return deferred.promise
        },
        close() {
          if (closed) return
          closed = true
          controller.closedFrames++
        },
      }
      return frame
    },
    makeAudioData(opts = {}) {
      const format = opts.format === undefined ? "f32" : opts.format
      const frames = opts.frames ?? 128
      const channels = opts.channels ?? 2
      const sampleRate = opts.sampleRate ?? 48000
      const fill = opts.fill ?? 0x33
      controller.allocatedAudioData++
      let closed = false
      const byteSize = frames * channels * 4
      return {
        format,
        sampleRate,
        numberOfFrames: frames,
        numberOfChannels: channels,
        timestamp: 0,
        duration: Math.floor((frames * 1_000_000) / sampleRate),
        allocationSize() {
          return byteSize
        },
        copyTo(destination) {
          destination.fill(fill, 0, Math.min(byteSize, destination.byteLength))
        },
        close() {
          if (closed) return
          closed = true
          controller.closedAudioData++
        },
      }
    },
    makeEncodedChunk(bytes, type = "key", timestamp = 0) {
      return {
        type,
        timestamp,
        duration: 16_666,
        byteLength: bytes.byteLength,
        copyTo(destination) {
          destination.set(bytes, 0)
        },
      }
    },
  }

  function makeCodecClass(kind: FakeCodecInstance["kind"], bucket: FakeCodecInstance[]) {
    return class {
      state = "unconfigured"
      ondequeue: (() => void) | null = null
      decodeCalls = 0
      encodeCalls = 0
      queueSize = 0
      closed = false
      configuredConfig: Record<string, unknown> | undefined
      pendingFlush: Deferred<void> | undefined
      readonly kind = kind
      readonly emitOutput: (output: unknown, metadata?: EncodedChunkMetadataLike) => void
      readonly emitError: (error: unknown) => void

      constructor(init: {
        output: (output: unknown, metadata?: EncodedChunkMetadataLike) => void
        error: (error: unknown) => void
      }) {
        controller.allocatedCodecs++
        this.emitOutput = init.output
        this.emitError = init.error
        bucket.push(this)
      }

      get decodeQueueSize(): number {
        return this.queueSize
      }

      get encodeQueueSize(): number {
        return this.queueSize
      }

      triggerDequeue(): void {
        if (this.queueSize > 0) this.queueSize--
        this.ondequeue?.()
      }

      configure(config: Record<string, unknown>): void {
        if (controller.throwOnConfigure) throw new Error("Simulated native configure failure")
        this.configuredConfig = config
        this.state = "configured"
      }

      decode(chunk: unknown): void {
        this.decodeCalls++
        this.queueSize++
        const ts = (chunk as { timestamp?: number })?.timestamp ?? 0
        if (kind === "adec") {
          if (controller.autoDecodeMode === "immediate-1") {
            this.queueSize--
            this.emitOutput(controller.makeAudioData())
            this.ondequeue?.()
          }
          return
        }
        if (controller.autoDecodeMode === "manual") return
        if (controller.autoDecodeMode === "zero-output") {
          this.queueSize--
          this.ondequeue?.()
          return
        }
        if (controller.autoDecodeMode === "null-format") {
          this.queueSize--
          this.emitOutput(controller.makeFrame({ format: null, timestamp: ts }))
          this.ondequeue?.()
          return
        }
        if (controller.autoDecodeMode === "burst-2") {
          this.queueSize--
          this.emitOutput(controller.makeFrame({ timestamp: ts, fill: 0x11 }))
          this.emitOutput(controller.makeFrame({ timestamp: ts + 1, fill: 0x22 }))
          this.ondequeue?.()
          return
        }
        this.queueSize--
        this.emitOutput(controller.makeFrame({ timestamp: ts }))
        this.ondequeue?.()
      }

      encode(frame: unknown, options?: Record<string, unknown>): void {
        this.encodeCalls++
        this.queueSize++
        const ts = (frame as { timestamp?: number })?.timestamp ?? 0
        const keyFrame = Boolean(options?.keyFrame)
        if (controller.autoEncodeMode === "manual") return
        this.queueSize--
        const payload = new Uint8Array(controller.autoEncodeChunkBytes).fill(keyFrame ? 0xaa : 0x55)
        this.emitOutput(
          controller.makeEncodedChunk(payload, keyFrame ? "key" : "delta", ts),
          keyFrame
            ? { decoderConfig: { codec: "avc1.42001F", description: new Uint8Array([1, 2, 3, 4]) } }
            : undefined,
        )
        this.ondequeue?.()
      }

      flush(): Promise<void> {
        if (!controller.deferFlush) {
          this.queueSize = 0
          return Promise.resolve()
        }
        this.pendingFlush = createDeferred<void>()
        return this.pendingFlush.promise
      }

      reset(): void {
        this.queueSize = 0
        this.state = "unconfigured"
      }

      close(): void {
        if (this.closed) return
        this.closed = true
        this.state = "closed"
        controller.closedCodecs++
      }

      static async isConfigSupported(config: Record<string, unknown>) {
        if (controller.deferProbe) {
          const deferred = createDeferred<{ supported: boolean }>()
          pendingProbes.push(deferred)
          const res = await deferred.promise
          return { supported: res.supported, config }
        }
        return { supported: controller.probeSupported, config }
      }
    }
  }

  const VideoFrameFake = class {
    readonly format: string | null
    readonly codedWidth: number
    readonly codedHeight: number
    readonly timestamp: number
    readonly duration?: number | null
    #closed = false

    constructor(_data: Uint8Array, init: Record<string, unknown>) {
      controller.allocatedFrames++
      this.format = typeof init.format === "string" ? init.format : null
      this.codedWidth = Number(init.codedWidth ?? 16)
      this.codedHeight = Number(init.codedHeight ?? 16)
      this.timestamp = Number(init.timestamp ?? 0)
      this.duration = typeof init.duration === "number" ? init.duration : null
    }
    allocationSize() {
      return this.codedWidth * this.codedHeight * 4
    }
    copyTo() {
      return Promise.resolve([])
    }
    close() {
      if (this.#closed) return
      this.#closed = true
      controller.closedFrames++
    }
  }

  const AudioDataFake = class {
    readonly format: string | null
    readonly sampleRate: number
    readonly numberOfFrames: number
    readonly numberOfChannels: number
    readonly timestamp: number
    readonly duration: number
    #closed = false

    constructor(init: Record<string, unknown>) {
      controller.allocatedAudioData++
      this.format = typeof init.format === "string" ? init.format : "f32"
      this.sampleRate = Number(init.sampleRate ?? 48000)
      this.numberOfFrames = Number(init.numberOfFrames ?? 128)
      this.numberOfChannels = Number(init.numberOfChannels ?? 2)
      this.timestamp = Number(init.timestamp ?? 0)
      this.duration = 0
    }
    allocationSize() {
      return this.numberOfFrames * this.numberOfChannels * 4
    }
    copyTo() {}
    close() {
      if (this.#closed) return
      this.#closed = true
      controller.closedAudioData++
    }
  }

  const EncodedChunkFake = class {
    readonly type: "key" | "delta"
    readonly timestamp: number
    readonly duration?: number | null
    readonly byteLength: number
    readonly #data: Uint8Array
    constructor(init: Record<string, unknown>) {
      this.type = init.type === "key" ? "key" : "delta"
      this.timestamp = Number(init.timestamp ?? 0)
      this.duration = typeof init.duration === "number" ? init.duration : null
      const src = init.data as Uint8Array
      this.#data = new Uint8Array(src.byteLength)
      this.#data.set(src)
      this.byteLength = this.#data.byteLength
    }
    copyTo(dst: Uint8Array) {
      dst.set(this.#data, 0)
    }
  }

  ;(controller as { env: MediaCodecEnvironment }).env = {
    VideoDecoder: makeCodecClass("vdec", decoders),
    VideoEncoder: makeCodecClass("venc", encoders),
    AudioDecoder: makeCodecClass("adec", audioDecoders),
    AudioEncoder: makeCodecClass("aenc", audioEncoders),
    VideoFrame: VideoFrameFake,
    AudioData: AudioDataFake,
    EncodedVideoChunk: EncodedChunkFake,
    EncodedAudioChunk: EncodedChunkFake,
    isWebKit: false,
  }

  return controller
}

export interface InProcessMediaHost {
  readonly workerFactory: () => MediaWorkerLike
  readonly service: () => MediaService | undefined
  readonly events: string[]
  readonly terminatedCount: () => number
  readonly simulateCrashHoldingReader: () => void
  readonly dropDisposeAck: (drop: boolean) => void
}

/** In-process `MediaWorkerLike` running real `MediaService` and `attachServiceAccess`. */
export function createInProcessMediaHost(options: {
  readonly env: MediaCodecEnvironment
  readonly bounded?: boolean
  readonly flushDrainTimeoutMs?: number
  readonly credit?: PartitionedMediaCredit
}): InProcessMediaHost {
  let service: MediaService | undefined
  let readerBootstrap: SharedArrayBuffer | undefined
  let worker: MediaWorkerLike | undefined
  let terminated = 0
  let suppressDisposeAck = false
  const events: string[] = []

  const workerFactory = (): MediaWorkerLike => {
    const instance: MediaWorkerLike = {
      onmessage: null,
      onerror: null,
      postMessage(message: MediaServiceRequest) {
        events.push(`to-worker:${message.type}`)
        if (message.type === MediaServiceMessageType.BOOTSTRAP) {
          readerBootstrap = message.readers
          const access = attachServiceAccess(message.readers)
          service = new MediaService(
            (reply: MediaServiceReply) => {
              events.push(`from-worker:${reply.type}`)
              if (suppressDisposeAck && reply.type === MediaServiceMessageType.DISPOSED) return
              queueMicrotask(() => instance.onmessage?.({ data: reply }))
            },
            {
              access,
              env: options.env,
              bounded: options.bounded ?? message.bounded,
              flushDrainTimeoutMs: options.flushDrainTimeoutMs,
              credit: options.credit,
            },
          )
          return
        }
        queueMicrotask(() => service?.receive(message))
      },
      terminate() {
        terminated++
        events.push("worker:terminate")
      },
    }
    worker = instance
    return instance
  }

  return {
    workerFactory,
    service: () => service,
    events,
    terminatedCount: () => terminated,
    dropDisposeAck(drop) {
      suppressDisposeAck = drop
    },
    simulateCrashHoldingReader() {
      if (!readerBootstrap || !worker) throw new Error("Worker not started")
      // Directly increment the reader count word without ever calling leave(),
      // simulating a Worker dying mid-access.run() so fence.close() parks at -2.
      const cells = new Int32Array(readerBootstrap, 0, 1)
      Atomics.add(cells, 0, 1)
      worker.onerror?.(new Error("Simulated media Worker crash inside access.run"))
    },
  }
}

export class GuestMediaDriver {
  readonly memory: WebAssembly.Memory
  readonly guest: MediaGuest
  readonly imports: Record<string, (...args: never[]) => number>
  #nextRequestId = 1

  constructor(connection: MediaConnection, hooks?: MediaSignalHooks, live: () => void = () => {}) {
    this.memory = new WebAssembly.Memory({ initial: 16 })
    this.guest = createMediaGuest(connection, () => this.memory, live, hooks)
    this.imports = this.guest.imports.runtime_media as Record<string, (...args: never[]) => number>
  }

  nextReqId(): number {
    return this.#nextRequestId++
  }

  open(flags = 0): { status: number; connId: number } {
    const outPtr = 64
    const status = this.imports.open!(flags as never, outPtr as never)
    const connId = new DataView(this.memory.buffer, outPtr, 4).getUint32(0, true)
    return { status, connId }
  }

  appendRaw(connId: number, bytes: Uint8Array): number {
    const ptr = 4096
    new Uint8Array(this.memory.buffer, ptr, bytes.byteLength).set(bytes)
    return this.imports.append!(connId as never, ptr as never, bytes.byteLength as never)
  }

  sendCommand(
    connId: number,
    opcode: MediaCommandOpcode,
    meta: Record<string, unknown> = {},
    binary?: Uint8Array,
    requestId = this.nextReqId(),
  ): { status: number; requestId: number } {
    const record = encodeMediaCommand(opcode, requestId, meta, binary)
    return { status: this.appendRaw(connId, record), requestId }
  }

  drainReplies(connId: number, timeoutNs = 0n): { status: number; replies: DecodedMediaReply[] } {
    const writtenPtr = 128
    const bufPtr = 65536
    const bufLen = 65536
    const status = this.imports.completions!(
      connId as never,
      bufPtr as never,
      bufLen as never,
      timeoutNs as never,
      writtenPtr as never,
    )
    if (status !== 0) return { status, replies: [] }
    const written = new DataView(this.memory.buffer, writtenPtr, 4).getUint32(0, true)
    const slice = new Uint8Array(this.memory.buffer, bufPtr, written)
    return { status: 0, replies: decodeMediaReplies(slice, written) }
  }

  arenaWrite(connId: number, data: Uint8Array): { status: number; handle?: MediaArenaHandle } {
    const slotPtr = 256
    const srcPtr = 131072
    new Uint8Array(this.memory.buffer, srcPtr, data.byteLength).set(data)
    const status = this.imports.arena_write!(
      connId as never,
      slotPtr as never,
      srcPtr as never,
      data.byteLength as never,
    )
    if (status !== 0) return { status }
    const view = new DataView(this.memory.buffer, slotPtr, MEDIA_ARENA_LAYOUT.handleBytes)
    return {
      status: 0,
      handle: {
        slotId: view.getUint32(0, true),
        generation: view.getUint32(4, true),
        offset: view.getUint32(8, true),
        length: view.getUint32(12, true),
      },
    }
  }

  arenaRead(
    connId: number,
    handle: MediaArenaHandle,
    length = handle.length,
  ): {
    status: number
    bytes: Uint8Array
  } {
    const handlePtr = 512
    const dstPtr = 262144
    const view = new DataView(this.memory.buffer, handlePtr, MEDIA_ARENA_LAYOUT.handleBytes)
    view.setUint32(0, handle.slotId, true)
    view.setUint32(4, handle.generation, true)
    view.setUint32(8, handle.offset, true)
    view.setUint32(12, handle.length, true)
    const status = this.imports.arena_read!(
      connId as never,
      handlePtr as never,
      dstPtr as never,
      length as never,
    )
    const out = new Uint8Array(length)
    if (status === 0) out.set(new Uint8Array(this.memory.buffer, dstPtr, length))
    return { status, bytes: out }
  }

  close(connId: number): number {
    return this.imports.close!(connId as never)
  }
}

export async function flushMicrotasks(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
  }
}

/** Opens one granted connection against fake codecs, as a program on this thread. */
export async function openConnectedPair(options?: {
  readonly bounded?: boolean
  readonly flushDrainTimeoutMs?: number
  readonly commandBytes?: number
  readonly replyBytes?: number
  readonly uploadArenaBytes?: number
  readonly downloadArenaBytes?: number
  readonly allowSmallTestArena?: boolean
}) {
  const codecs = createFakeCodecController()
  const host = createInProcessMediaHost({
    env: codecs.env,
    bounded: options?.bounded ?? true,
    flushDrainTimeoutMs: options?.flushDrainTimeoutMs ?? 80,
  })
  const owner = createMediaOwner(() => {}, {
    workerFactory: host.workerFactory,
    retireTimeoutMs: 250,
    joinTimeoutMs: 120,
  })
  const grant = owner.media.grant({
    commandBytes: options?.commandBytes,
    replyBytes: options?.replyBytes,
    uploadArenaBytes: options?.uploadArenaBytes,
    downloadArenaBytes: options?.downloadArenaBytes,
    allowSmallTestArena: options?.allowSmallTestArena,
  })
  const driver = new GuestMediaDriver(grant.connection)
  // Open asynchronously: mark status open via host message loop by letting MessageChannel deliver.
  const control = new Int32Array(grant.connection.shared.control, 0, 16)
  // Because GuestMediaDriver runs on the same thread in unit tests, simulate open handshake:
  grant.connection.port.postMessage({ type: "open", id: grant.connection.shared.id })
  await flushMicrotasks()
  if (Atomics.load(control, OpenControl.status) !== OpenStatus.open) {
    throw new Error("The media connection did not open")
  }
  Atomics.store(control, OpenControl.claim, OpenClaim.open)
  return { codecs, host, owner, grant, driver, connId: grant.connection.shared.id }
}
