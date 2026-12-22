import { WasmImportModule } from "../memory/wasm-format.js"
import { describe, expect, test } from "bun:test"
import { createAbsentAudioGuest, createAudioGuest } from "../browser/audio/guest.js"
import { workerImportProfile } from "../browser/worker/fork-controller.js"
import { prepareAudio } from "../browser/audio/prepare-audio.js"
import {
  AUDIO_DEFAULT_QUANTUM_FRAMES,
  AUDIO_ERRNO,
  AUDIO_HEADER_BYTES,
  AUDIO_LIMITS,
  AudioContextStateCode,
  AudioContextStateName,
  AudioControlOp,
  AudioDirection,
  AudioDrainState,
  AudioGuestMessageType,
  AudioHeaderWord,
  AudioLockState,
  AudioOpenDescLayout,
  AudioOpenFlag,
  AudioOpenOutLayout,
  AudioOpenStatus,
  AudioSlotState,
  AudioStatusFlag,
  AudioStatusOutLayout,
  AudioWaitFlag,
  drainStateOf,
  packAudioStreamId,
} from "../browser/audio/protocol.js"
import { AudioPcmRing } from "../browser/audio/ring.js"
import { createFakeAudioHarness, openSlotThroughPort, waitUntil } from "./helpers/audio-harness.js"

interface AudioImportTable {
  open(descPtr: number, outPtr: number): number
  write(id: number, pcmPtr: number, frames: number): number
  read(id: number, pcmPtr: number, frames: number): number
  wait(id: number, minFrames: number, timeoutNs: bigint, flags: number): number
  status(id: number, outPtr: number): number
  control(id: number, op: number, arg: number): number
  close(id: number): number
}

function writeOpenDesc(
  memory: WebAssembly.Memory,
  ptr: number,
  desc: {
    direction: AudioDirection
    channels: number
    sampleRate: number
    ringFrames: number
    flags: number
  },
): void {
  const view = new DataView(memory.buffer, ptr, AudioOpenDescLayout.BYTE_LENGTH)
  view.setUint32(AudioOpenDescLayout.DIRECTION, desc.direction, true)
  view.setUint32(AudioOpenDescLayout.CHANNELS, desc.channels, true)
  view.setUint32(AudioOpenDescLayout.SAMPLE_RATE, desc.sampleRate, true)
  view.setUint32(AudioOpenDescLayout.RING_FRAMES, desc.ringFrames, true)
  view.setUint32(AudioOpenDescLayout.FLAGS, desc.flags, true)
}

function readOpenOut(memory: WebAssembly.Memory, ptr: number) {
  const view = new DataView(memory.buffer, ptr, AudioOpenOutLayout.BYTE_LENGTH)
  return {
    streamId: view.getUint32(AudioOpenOutLayout.STREAM_ID, true),
    sampleRate: view.getUint32(AudioOpenOutLayout.SAMPLE_RATE, true),
    channels: view.getUint32(AudioOpenOutLayout.CHANNELS, true),
    quantumFrames: view.getUint32(AudioOpenOutLayout.QUANTUM_FRAMES, true),
    prefillFrames: view.getUint32(AudioOpenOutLayout.PREFILL_FRAMES, true),
    capacityFrames: view.getUint32(AudioOpenOutLayout.CAPACITY_FRAMES, true),
  }
}

function readStatusOut(memory: WebAssembly.Memory, ptr: number) {
  const view = new DataView(memory.buffer, ptr, AudioStatusOutLayout.BYTE_LENGTH)
  return {
    contextState: view.getUint32(AudioStatusOutLayout.CONTEXT_STATE, true),
    availableFrames: view.getUint32(AudioStatusOutLayout.AVAILABLE_FRAMES, true),
    freeFrames: view.getUint32(AudioStatusOutLayout.FREE_FRAMES, true),
    xruns: view.getUint32(AudioStatusOutLayout.XRUNS, true),
    outputLatencyUs: view.getUint32(AudioStatusOutLayout.OUTPUT_LATENCY_US, true),
    flags: view.getUint32(AudioStatusOutLayout.FLAGS, true),
    framesProcessed: view.getBigUint64(AudioStatusOutLayout.FRAMES_PROCESSED, true),
  }
}

/** Minimal valid Wasm module (no imports). */
const EMPTY_WASM = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])

/** Minimal Wasm module importing `runtime_audio.close (i32) -> i32`. */
const AUDIO_IMPORT_WASM = new Uint8Array([
  0x00,
  0x61,
  0x73,
  0x6d,
  0x01,
  0x00,
  0x00,
  0x00,
  // Type section: 1 func type (i32) -> (i32)
  0x01,
  0x06,
  0x01,
  0x60,
  0x01,
  0x7f,
  0x01,
  0x7f,
  // Import section: "runtime_audio" "close" func 0
  0x02,
  0x17,
  0x01,
  0x0d,
  ...Array.from(WasmImportModule.RuntimeAudio, (ch) => ch.charCodeAt(0)),
  0x05,
  ...Array.from("close", (ch) => ch.charCodeAt(0)),
  0x00,
  0x00,
])

function preOpenSlot(
  buffer: SharedArrayBuffer,
  direction: AudioDirection,
  channels: number,
  capacityFrames: number,
  prefillFrames: number,
  contextState: AudioContextStateCode = AudioContextStateCode.RUNNING,
  generation = 1,
): Int32Array {
  const header = new Int32Array(buffer, 0, AUDIO_HEADER_BYTES / 4)
  Atomics.store(header, AudioHeaderWord.GENERATION, generation)
  Atomics.store(header, AudioHeaderWord.SLOT_STATE, AudioSlotState.OPEN)
  Atomics.store(header, AudioHeaderWord.OPEN_STATUS, AudioOpenStatus.READY)
  Atomics.store(header, AudioHeaderWord.DIRECTION, direction)
  Atomics.store(header, AudioHeaderWord.SAMPLE_RATE, 48_000)
  Atomics.store(header, AudioHeaderWord.CHANNELS, channels)
  Atomics.store(header, AudioHeaderWord.CAPACITY_FRAMES, capacityFrames)
  Atomics.store(header, AudioHeaderWord.QUANTUM_FRAMES, AUDIO_DEFAULT_QUANTUM_FRAMES)
  Atomics.store(header, AudioHeaderWord.PREFILL_FRAMES, prefillFrames)
  Atomics.store(header, AudioHeaderWord.CONTEXT_STATE, contextState)
  return header
}

const AUDIO_WAIT_WORKER_URL = new URL("./fixtures/audio/audio-wait-worker.ts", import.meta.url).href

async function spawnAudioSessionWorker(
  connection: Parameters<typeof createAudioGuest>[0],
  port: MessagePort,
): Promise<{
  call(step: Record<string, unknown>): Promise<Record<string, unknown>>
  terminate(): void
}> {
  const worker = new Worker(AUDIO_WAIT_WORKER_URL)
  let pendingResolve: ((value: Record<string, unknown>) => void) | undefined
  let pendingReject: ((error: Error) => void) | undefined
  worker.onerror = (event) => {
    pendingReject?.(new Error(`Audio worker error: ${event.message}`))
  }
  worker.onmessage = (event: MessageEvent<{ phase: string; result?: Record<string, unknown> }>) => {
    const resolve = pendingResolve
    pendingResolve = undefined
    pendingReject = undefined
    resolve?.(event.data.result ?? {})
  }
  await new Promise<void>((resolve, reject) => {
    pendingResolve = () => resolve()
    pendingReject = reject
    worker.postMessage({ kind: "session-init", connection: { ...connection, port } }, [port])
  })
  return {
    call(step: Record<string, unknown>): Promise<Record<string, unknown>> {
      return new Promise((resolve, reject) => {
        pendingResolve = resolve
        pendingReject = reject
        worker.postMessage({ kind: "session-step", step })
      })
    },
    terminate() {
      worker.terminate()
    },
  }
}

describe("browser/audio prepareAudio and ABSENT_REGISTRY", () => {
  test("selects only audio importers and binds ABSENT_REGISTRY when ungranted", async () => {
    const emptyModule = new WebAssembly.Module(EMPTY_WASM)
    const audioModule = new WebAssembly.Module(AUDIO_IMPORT_WASM)
    const memory = new WebAssembly.Memory({ initial: 1 })

    expect(workerImportProfile(emptyModule).audio).toBe(false)
    expect(workerImportProfile(audioModule).audio).toBe(true)
    const absent = prepareAudio(
      undefined,
      () => memory,
      () => {},
    )
    await WebAssembly.instantiate(audioModule, absent.imports)
    const api = absent.imports[WasmImportModule.RuntimeAudio] as unknown as AudioImportTable

    writeOpenDesc(memory, 0, {
      direction: AudioDirection.PLAYBACK,
      channels: 2,
      sampleRate: 48_000,
      ringFrames: 0,
      flags: AudioOpenFlag.NONE,
    })
    expect(api.open(0, 64)).toBe(AUDIO_ERRNO.NODEV)
    expect(api.write(16, 128, 4)).toBe(AUDIO_ERRNO.BADF)
    expect(api.read(16, 128, 4)).toBe(AUDIO_ERRNO.BADF)
    expect(api.wait(16, 1, 0n, 0)).toBe(AUDIO_ERRNO.BADF)
    expect(api.status(16, 256)).toBe(AUDIO_ERRNO.BADF)
    expect(api.control(16, AudioControlOp.FLUSH_DRAIN, 0)).toBe(AUDIO_ERRNO.BADF)
    expect(api.close(16)).toBe(AUDIO_ERRNO.BADF)
    // Out-of-bounds pointer returns -EINVAL.
    expect(api.open(0xffff_f000, 64)).toBe(AUDIO_ERRNO.INVAL)
    absent.detach()
    absent.dispose()

    const directAbsent = createAbsentAudioGuest(
      () => memory,
      () => {},
    )
    const directApi = directAbsent.imports[
      WasmImportModule.RuntimeAudio
    ] as unknown as AudioImportTable
    expect(directApi.open(0, 64)).toBe(AUDIO_ERRNO.NODEV)
  })
})

describe("browser/audio guest wait thresholds, suspension, signals, and threaded slot reuse", () => {
  test("enforces reachable wait() thresholds, pre-prefill limit, and AUDIO_WAIT_DRAINED contract", async () => {
    const harness = createFakeAudioHarness()
    const grant = harness.owner.grant({ playback: true, capture: true, slotBytes: 16 * 1024 })
    const memory = new WebAssembly.Memory({ initial: 2 })
    const guest = createAudioGuest(
      grant.connection,
      () => memory,
      () => {},
    )
    const api = guest.imports[WasmImportModule.RuntimeAudio] as unknown as AudioImportTable

    // Playback slot (slotIndex 0): capacity 512, prefill 384 (capacity - prefill = 128).
    const playbackHeader = preOpenSlot(
      grant.connection.slots[0]!.buffer,
      AudioDirection.PLAYBACK,
      2,
      512,
      384,
    )
    const playbackId = packAudioStreamId(0, 1)

    // Invalid thresholds: 0, > capacity - quantum (384), and pre-prefill > capacity - prefill (128).
    expect(api.wait(playbackId, 0, 0n, AudioWaitFlag.NONE)).toBe(AUDIO_ERRNO.INVAL)
    expect(api.wait(playbackId, 385, 0n, AudioWaitFlag.NONE)).toBe(AUDIO_ERRNO.INVAL)
    expect(api.wait(playbackId, 129, 0n, AudioWaitFlag.NONE)).toBe(AUDIO_ERRNO.INVAL)
    expect(api.wait(playbackId, 128, 0n, AudioWaitFlag.NONE)).toBe(AUDIO_ERRNO.OK)

    // AUDIO_WAIT_DRAINED rejected before FLUSH_DRAIN or with non-zero minFrames.
    expect(api.wait(playbackId, 0, 0n, AudioWaitFlag.WAIT_DRAINED)).toBe(AUDIO_ERRNO.INVAL)
    expect(api.control(playbackId, AudioControlOp.FLUSH_DRAIN, 0)).toBe(AUDIO_ERRNO.OK)
    expect(api.wait(playbackId, 1, 0n, AudioWaitFlag.WAIT_DRAINED)).toBe(AUDIO_ERRNO.INVAL)
    // Mark drained and verify WAIT_DRAINED succeeds immediately, then writing clears DRAIN_STATE.
    Atomics.store(playbackHeader, AudioHeaderWord.DRAIN_STATE, AudioDrainState.DRAINED)
    expect(api.wait(playbackId, 0, 0n, AudioWaitFlag.WAIT_DRAINED)).toBe(AUDIO_ERRNO.OK)
    expect(api.write(playbackId, 1024, 16)).toBe(16)
    expect(api.wait(playbackId, 0, 0n, AudioWaitFlag.WAIT_DRAINED)).toBe(AUDIO_ERRNO.INVAL)
    expect(api.control(playbackId, AudioControlOp.FLUSH_DRAIN, 0)).toBe(AUDIO_ERRNO.OK)
    expect(drainStateOf(Atomics.load(playbackHeader, AudioHeaderWord.DRAIN_STATE))).toBe(
      AudioDrainState.DRAINING,
    )

    // Capture slot (slotIndex 1): capacity 512, full ring -> 1-frame read -> valid wait returns immediately; > capacity - quantum returns -EINVAL.
    const captureHeader = preOpenSlot(
      grant.connection.slots[1]!.buffer,
      AudioDirection.CAPTURE,
      2,
      512,
      128,
    )
    const captureId = packAudioStreamId(1, 1)
    Atomics.store(captureHeader, AudioHeaderWord.WORKLET_INDEX, 512)
    expect(api.read(captureId, 1024, 1)).toBe(1)
    expect(api.wait(captureId, 384, 0n, AudioWaitFlag.NONE)).toBe(AUDIO_ERRNO.OK)
    expect(api.wait(captureId, 385, 0n, AudioWaitFlag.NONE)).toBe(AUDIO_ERRNO.INVAL)
    expect(api.wait(captureId, 0, 0n, AudioWaitFlag.NONE)).toBe(AUDIO_ERRNO.INVAL)
    expect(api.wait(captureId, 0, 0n, AudioWaitFlag.WAIT_DRAINED)).toBe(AUDIO_ERRNO.INVAL)

    guest.dispose()
    grant.dispose()
    await grant.retired()
    await harness.owner.dispose()
  })

  test("handles suspended context prefill, immediate -EAGAIN, AUDIO_WAIT_FOR_RESUME, terminal priority, and lock-free signal delivery", async () => {
    const harness = createFakeAudioHarness({ initialState: AudioContextStateName.SUSPENDED })
    const grant = harness.owner.grant({ playback: true, slotBytes: 16 * 1024 })
    const memory = new WebAssembly.Memory({ initial: 2 })
    let signalPending = false
    let lockStateInsideSignal: { guestLock: number; ioLock: number } | undefined
    const unwindSentinel = new Error("siglongjmp-unwind")
    let throwSigLongJmp = false

    const guest = createAudioGuest(
      grant.connection,
      () => memory,
      () => {},
      {
        interruptPending: () => signalPending,
        signalDispatcher: () => {
          const hdr = new Int32Array(grant.connection.slots[0]!.buffer, 0, AUDIO_HEADER_BYTES / 4)
          lockStateInsideSignal = {
            guestLock: Atomics.load(hdr, AudioHeaderWord.GUEST_LOCK),
            ioLock: Atomics.load(hdr, AudioHeaderWord.IO_LOCK),
          }
          signalPending = false
          if (throwSigLongJmp) throw unwindSentinel
        },
      },
    )
    const api = guest.imports[WasmImportModule.RuntimeAudio] as unknown as AudioImportTable

    const header = preOpenSlot(
      grant.connection.slots[0]!.buffer,
      AudioDirection.PLAYBACK,
      2,
      512,
      256,
      AudioContextStateCode.SUSPENDED,
    )
    const streamId = packAudioStreamId(0, 1)

    // Suspended context still allows prefill while free space >= minFrames.
    expect(api.wait(streamId, 256, 0n, AudioWaitFlag.NONE)).toBe(AUDIO_ERRNO.OK)
    expect(api.write(streamId, 1024, 512)).toBe(512)
    expect(api.write(streamId, 1024, 1)).toBe(AUDIO_ERRNO.AGAIN)

    // Full while suspended: default wait returns immediate -EAGAIN.
    expect(api.wait(streamId, 128, 1_000_000_000n, AudioWaitFlag.NONE)).toBe(AUDIO_ERRNO.AGAIN)

    // Opt-in AUDIO_WAIT_FOR_RESUME waits until timeout (-ETIMEDOUT).
    expect(api.wait(streamId, 128, 15_000_000n, AudioWaitFlag.WAIT_FOR_RESUME)).toBe(
      AUDIO_ERRNO.TIMEDOUT,
    )

    // Signal delivered during suspended infinite wait at lock-free boundary -> -EINTR.
    signalPending = true
    expect(api.wait(streamId, 128, -1n, AudioWaitFlag.WAIT_FOR_RESUME)).toBe(AUDIO_ERRNO.INTR)
    expect(lockStateInsideSignal).toEqual({
      guestLock: AudioLockState.FREE,
      ioLock: AudioLockState.FREE,
    })

    // Signal handler unwinding via siglongjmp escapes unchanged (never converted to -EINVAL) with all locks free.
    signalPending = true
    throwSigLongJmp = true
    let caughtWaitUnwind: unknown
    try {
      api.wait(streamId, 128, -1n, AudioWaitFlag.WAIT_FOR_RESUME)
    } catch (error) {
      caughtWaitUnwind = error
    }
    expect(caughtWaitUnwind).toBe(unwindSentinel)
    expect(Atomics.load(header, AudioHeaderWord.GUEST_LOCK)).toBe(AudioLockState.FREE)
    expect(Atomics.load(header, AudioHeaderWord.IO_LOCK)).toBe(AudioLockState.FREE)
    throwSigLongJmp = false

    // Terminal state takes priority over suspension.
    Atomics.store(header, AudioHeaderWord.TERMINAL_ERRNO, AUDIO_ERRNO.IO)
    expect(api.wait(streamId, 128, 0n, AudioWaitFlag.WAIT_FOR_RESUME)).toBe(AUDIO_ERRNO.IO)

    // Verify status() reports TERMINAL flag and fields cleanly.
    expect(api.status(streamId, 512)).toBe(AUDIO_ERRNO.OK)
    const st = readStatusOut(memory, 512)
    expect(st.contextState).toBe(AudioContextStateCode.SUSPENDED)
    expect(st.availableFrames).toBe(512)
    expect(st.freeFrames).toBe(0)
    expect((st.flags & AudioStatusFlag.TERMINAL) !== 0).toBe(true)

    guest.dispose()
    grant.dispose()
    await grant.retired()
    await harness.owner.dispose()
  })

  test("posts CANCEL_OPEN before signalDispatcher (including siglongjmp) and supports AUDIO_OPEN_EXACT_RATE", async () => {
    const memory = new WebAssembly.Memory({ initial: 2 })
    const channel = new MessageChannel()
    const observedEvents: string[] = []
    channel.port1.onmessage = (event) => {
      observedEvents.push(`msg:${(event.data as { type: string }).type}`)
    }

    const slotBuffer = new SharedArrayBuffer(AUDIO_HEADER_BYTES + 16 * 1024)
    const slotHeader = new Int32Array(slotBuffer, 0, AUDIO_HEADER_BYTES / 4)
    Atomics.store(slotHeader, AudioHeaderWord.GENERATION, 1)
    Atomics.store(slotHeader, AudioHeaderWord.SLOT_STATE, AudioSlotState.FREE)
    Atomics.store(slotHeader, AudioHeaderWord.DIRECTION, AudioDirection.PLAYBACK)

    const revocation = new SharedArrayBuffer(64)
    let interrupt = true
    const guest = createAudioGuest(
      {
        port: channel.port2,
        revocation,
        slots: [
          {
            slotIndex: 0,
            direction: AudioDirection.PLAYBACK,
            slotBytes: 16 * 1024,
            buffer: slotBuffer,
          },
        ],
      },
      () => memory,
      () => {},
      {
        interruptPending: () => interrupt,
        signalDispatcher: () => {
          observedEvents.push("signalDispatcher")
          interrupt = false
        },
      },
    )
    const api = guest.imports[WasmImportModule.RuntimeAudio] as unknown as AudioImportTable

    writeOpenDesc(memory, 0, {
      direction: AudioDirection.PLAYBACK,
      channels: 2,
      sampleRate: 48_000,
      ringFrames: 0,
      flags: AudioOpenFlag.NONE,
    })

    // Signal fires on first poll slice -> atomically moves OPENING -> CLOSING, posts CANCEL_OPEN before signalDispatcher -> returns -EINTR.
    expect(api.open(0, 64)).toBe(AUDIO_ERRNO.INTR)
    expect(Atomics.load(slotHeader, AudioHeaderWord.SLOT_STATE)).toBe(AudioSlotState.CLOSING)
    await waitUntil(() => observedEvents.length >= 3)
    expect(observedEvents).toEqual([
      "signalDispatcher",
      `msg:${AudioGuestMessageType.OPEN}`,
      `msg:${AudioGuestMessageType.CANCEL_OPEN}`,
    ])

    // Verify exact order when posting via synchronous spy port (no MessagePort async hop) and unchanged unwind escape:
    const syncOrder: string[] = []
    const syncBuffer = new SharedArrayBuffer(AUDIO_HEADER_BYTES + 16 * 1024)
    const syncHdr = new Int32Array(syncBuffer, 0, AUDIO_HEADER_BYTES / 4)
    Atomics.store(syncHdr, AudioHeaderWord.GENERATION, 1)
    Atomics.store(syncHdr, AudioHeaderWord.SLOT_STATE, AudioSlotState.FREE)
    Atomics.store(syncHdr, AudioHeaderWord.DIRECTION, AudioDirection.PLAYBACK)
    const syncPort = {
      postMessage(msg: { type: string }) {
        syncOrder.push(`post:${msg.type}`)
      },
      close() {},
    } as unknown as MessagePort

    let jumpSignal = true
    const openUnwindSentinel = new Error("siglongjmp-open")
    const jumpGuest = createAudioGuest(
      {
        port: syncPort,
        revocation: new SharedArrayBuffer(64),
        slots: [
          {
            slotIndex: 0,
            direction: AudioDirection.PLAYBACK,
            slotBytes: 16 * 1024,
            buffer: syncBuffer,
          },
        ],
      },
      () => memory,
      () => {},
      {
        interruptPending: () => jumpSignal,
        signalDispatcher: () => {
          syncOrder.push("dispatcher")
          jumpSignal = false
          throw openUnwindSentinel
        },
      },
    )
    const jumpApi = jumpGuest.imports[WasmImportModule.RuntimeAudio] as unknown as AudioImportTable
    let caughtOpenUnwind: unknown
    try {
      jumpApi.open(0, 64)
    } catch (error) {
      caughtOpenUnwind = error
    }
    expect(caughtOpenUnwind).toBe(openUnwindSentinel)
    expect(syncOrder).toEqual([
      `post:${AudioGuestMessageType.OPEN}`,
      `post:${AudioGuestMessageType.CANCEL_OPEN}`,
      "dispatcher",
    ])
    expect(Atomics.load(syncHdr, AudioHeaderWord.GUEST_LOCK)).toBe(AudioLockState.FREE)

    // Verify AUDIO_OPEN_EXACT_RATE mismatch returns -ENOTSUP via synchronous page reply.
    const exactBuffer = new SharedArrayBuffer(AUDIO_HEADER_BYTES + 16 * 1024)
    const exactHdr = new Int32Array(exactBuffer, 0, AUDIO_HEADER_BYTES / 4)
    Atomics.store(exactHdr, AudioHeaderWord.GENERATION, 1)
    Atomics.store(exactHdr, AudioHeaderWord.SLOT_STATE, AudioSlotState.FREE)
    Atomics.store(exactHdr, AudioHeaderWord.DIRECTION, AudioDirection.PLAYBACK)
    const exactPort = {
      postMessage(msg: { type: string; flags?: number; sampleRate?: number }) {
        if (msg.type === AudioGuestMessageType.OPEN) {
          const mismatch =
            (msg.flags! & AudioOpenFlag.EXACT_RATE) !== 0 && msg.sampleRate !== 48_000
          Atomics.store(
            exactHdr,
            AudioHeaderWord.OPEN_STATUS,
            mismatch ? AUDIO_ERRNO.NOTSUP : AudioOpenStatus.READY,
          )
          if (!mismatch) {
            Atomics.store(exactHdr, AudioHeaderWord.SAMPLE_RATE, 48_000)
            Atomics.store(exactHdr, AudioHeaderWord.CHANNELS, 2)
            Atomics.store(exactHdr, AudioHeaderWord.QUANTUM_FRAMES, 128)
            Atomics.store(exactHdr, AudioHeaderWord.PREFILL_FRAMES, 512)
            Atomics.store(exactHdr, AudioHeaderWord.CAPACITY_FRAMES, 2048)
            Atomics.store(exactHdr, AudioHeaderWord.SLOT_STATE, AudioSlotState.OPEN)
          }
          Atomics.notify(exactHdr, AudioHeaderWord.OPEN_STATUS)
        }
      },
      close() {},
    } as unknown as MessagePort

    const exactGuest = createAudioGuest(
      {
        port: exactPort,
        revocation: new SharedArrayBuffer(64),
        slots: [
          {
            slotIndex: 0,
            direction: AudioDirection.PLAYBACK,
            slotBytes: 16 * 1024,
            buffer: exactBuffer,
          },
        ],
      },
      () => memory,
      () => {},
    )
    const exactApi = exactGuest.imports[
      WasmImportModule.RuntimeAudio
    ] as unknown as AudioImportTable
    writeOpenDesc(memory, 0, {
      direction: AudioDirection.PLAYBACK,
      channels: 2,
      sampleRate: 44_100,
      ringFrames: 0,
      flags: AudioOpenFlag.EXACT_RATE,
    })
    expect(exactApi.open(0, 64)).toBe(AUDIO_ERRNO.NOTSUP)
    // Slot released back to FREE with generation incremented to 2!
    expect(Atomics.load(exactHdr, AudioHeaderWord.SLOT_STATE)).toBe(AudioSlotState.FREE)
    expect(Atomics.load(exactHdr, AudioHeaderWord.GENERATION)).toBe(2)

    // Matching open succeeds with generation 2!
    writeOpenDesc(memory, 0, {
      direction: AudioDirection.PLAYBACK,
      channels: 2,
      sampleRate: 44_100,
      ringFrames: 0,
      flags: AudioOpenFlag.NONE,
    })
    expect(exactApi.open(0, 64)).toBe(AUDIO_ERRNO.OK)
    const out = readOpenOut(memory, 64)
    expect(out.streamId).toBe(packAudioStreamId(0, 2))
    expect(out.sampleRate).toBe(48_000)

    channel.port1.close()
    guest.dispose()
  })

  test("supports cross-thread open/write/close, rejects stale close across reuse, waits for inFlightGuestOps before reuse, and retires at 0x7ff_ffff", async () => {
    const harness = createFakeAudioHarness()
    const grant = harness.owner.grant({ playback: true, slotBytes: 16 * 1024 })
    const memory = new WebAssembly.Memory({ initial: 2 })

    const portA = grant.attachThread()
    const portB = grant.attachThread()
    const guestA = createAudioGuest(
      { ...grant.connection, port: portA.port },
      () => memory,
      () => {},
    )
    const guestB = createAudioGuest(
      { ...grant.connection, port: portB.port },
      () => memory,
      () => {},
    )
    const apiA = guestA.imports[WasmImportModule.RuntimeAudio] as unknown as AudioImportTable
    const apiB = guestB.imports[WasmImportModule.RuntimeAudio] as unknown as AudioImportTable

    const slot = grant.connection.slots[0]!
    const header = preOpenSlot(slot.buffer, AudioDirection.PLAYBACK, 2, 2048, 512)
    const oldId = packAudioStreamId(0, 1)

    // Thread B writes and queries status on Thread A's open stream.
    expect(apiB.write(oldId, 1024, 64)).toBe(64)
    expect(apiB.status(oldId, 256)).toBe(AUDIO_ERRNO.OK)
    expect(readStatusOut(memory, 256).availableFrames).toBe(64)

    // Concurrent ioLock contention returns -EBUSY.
    Atomics.store(header, AudioHeaderWord.IO_LOCK, AudioLockState.HELD)
    expect(apiB.write(oldId, 1024, 16)).toBe(AUDIO_ERRNO.BUSY)
    expect(apiB.control(oldId, AudioControlOp.DROP, 0)).toBe(AUDIO_ERRNO.BUSY)
    Atomics.store(header, AudioHeaderWord.IO_LOCK, AudioLockState.FREE)

    // Secondary thread detach() leaves sibling stream healthy.
    guestB.detach()
    portB.revoke()
    expect(apiA.write(oldId, 1024, 32)).toBe(32)

    // Simulate paused in-flight guest op while closing: page must NOT advance generation until unpin!
    Atomics.store(header, AudioHeaderWord.IN_FLIGHT_GUEST_OPS, 1)
    expect(apiA.close(oldId)).toBe(AUDIO_ERRNO.OK)
    // Idempotent close on same incarnation while CLOSING returns 0.
    expect(apiA.close(oldId)).toBe(AUDIO_ERRNO.OK)
    await Bun.sleep(25)
    expect(Atomics.load(header, AudioHeaderWord.GENERATION)).toBe(1)
    expect(Atomics.load(header, AudioHeaderWord.SLOT_STATE)).toBe(AudioSlotState.CLOSING)

    // Release inFlightGuestOps -> page recycles slot to FREE with generation 2!
    Atomics.store(header, AudioHeaderWord.IN_FLIGHT_GUEST_OPS, 0)
    Atomics.add(header, AudioHeaderWord.CLOSE_WAKE, 1)
    Atomics.notify(header, AudioHeaderWord.CLOSE_WAKE)
    await waitUntil(
      () =>
        Atomics.load(header, AudioHeaderWord.SLOT_STATE) === AudioSlotState.FREE &&
        Atomics.load(header, AudioHeaderWord.GENERATION) === 2,
    )

    // Reopen slot at generation 2 -> stale close(oldId) returns -EBADF without closing new incarnation!
    preOpenSlot(
      slot.buffer,
      AudioDirection.PLAYBACK,
      2,
      2048,
      512,
      AudioContextStateCode.RUNNING,
      2,
    )
    const newId = packAudioStreamId(0, 2)
    expect(apiA.close(oldId)).toBe(AUDIO_ERRNO.BADF)
    expect(Atomics.load(header, AudioHeaderWord.SLOT_STATE)).toBe(AudioSlotState.OPEN)
    expect(apiA.write(newId, 1024, 16)).toBe(16)

    // Verify permanent retirement at 27-bit generation limit (0x7ff_ffff).
    Atomics.store(header, AudioHeaderWord.GENERATION, AUDIO_LIMITS.maxGeneration)
    const maxGenId = packAudioStreamId(0, AUDIO_LIMITS.maxGeneration)
    expect(apiA.close(maxGenId)).toBe(AUDIO_ERRNO.OK)
    await waitUntil(
      () => Atomics.load(header, AudioHeaderWord.SLOT_STATE) === AudioSlotState.RETIRED,
    )

    // Subsequent open sees retired slot and returns -EMFILE.
    writeOpenDesc(memory, 0, {
      direction: AudioDirection.PLAYBACK,
      channels: 2,
      sampleRate: 48_000,
      ringFrames: 0,
      flags: AudioOpenFlag.NONE,
    })
    expect(apiA.open(0, 64)).toBe(AUDIO_ERRNO.MFILE)

    guestA.dispose()
    grant.dispose()
    await grant.retired()
    await harness.owner.dispose()
  })

  test("real Worker blocked in wait(AUDIO_WAIT_FOR_RESUME) wakes on resume and on processorerror with -EIO", async () => {
    const workerUrl = new URL("./fixtures/audio/audio-wait-worker.ts", import.meta.url).href

    const runWaitWorker = (
      connection: ReturnType<typeof createFakeAudioHarness>["owner"] extends never
        ? never
        : Parameters<typeof createAudioGuest>[0],
      streamId: number,
      minFrames: number,
      onWaiting: () => void | Promise<void>,
    ): Promise<number> =>
      new Promise((resolve, reject) => {
        const worker = new Worker(workerUrl)
        worker.onerror = (event) => {
          worker.terminate()
          reject(new Error(`Wait worker error: ${event.message}`))
        }
        worker.onmessage = (event: MessageEvent<{ phase: string; result?: number }>) => {
          if (event.data.phase === "waiting") {
            void Promise.resolve(onWaiting()).catch(reject)
            return
          }
          if (event.data.phase === "done") {
            worker.terminate()
            resolve(event.data.result!)
          }
        }
        worker.postMessage(
          {
            kind: "wait",
            connection,
            streamId,
            minFrames,
            timeoutNs: -1n,
            flags: AudioWaitFlag.WAIT_FOR_RESUME,
          },
          [connection.port],
        )
      })

    // 1. Blocked Worker wakes with 0 once AudioContext resumes and worklet renders a quantum.
    const harness1 = createFakeAudioHarness({ initialState: AudioContextStateName.SUSPENDED })
    const grant1 = harness1.owner.grant({ playback: true, slotBytes: 16 * 1024 })
    const slot1 = grant1.connection.slots[0]!
    const hdr1 = preOpenSlot(
      slot1.buffer,
      AudioDirection.PLAYBACK,
      2,
      512,
      256,
      AudioContextStateCode.SUSPENDED,
    )
    // Fill ring completely so wait(128) must block until resume + render.
    Atomics.store(hdr1, AudioHeaderWord.GUEST_INDEX, 512)
    const thread1 = grant1.attachThread()
    const result1 = await runWaitWorker(
      { ...grant1.connection, port: thread1.port },
      packAudioStreamId(0, 1),
      128,
      async () => {
        await Bun.sleep(15)
        await harness1.owner.resume()
        Atomics.store(hdr1, AudioHeaderWord.WORKLET_INDEX, 128)
        Atomics.add(hdr1, AudioHeaderWord.WAKE, 1)
        Atomics.notify(hdr1, AudioHeaderWord.WAKE)
      },
    )
    expect(result1).toBe(AUDIO_ERRNO.OK)
    grant1.dispose()
    await grant1.retired()
    await harness1.owner.dispose()

    // 2. Blocked Worker wakes immediately with -EIO on processorerror.
    const harness2 = createFakeAudioHarness({ initialState: AudioContextStateName.SUSPENDED })
    const grant2 = harness2.owner.grant({ playback: true, slotBytes: 16 * 1024 })
    const slot2 = grant2.connection.slots[0]!
    const hdr2 = preOpenSlot(
      slot2.buffer,
      AudioDirection.PLAYBACK,
      2,
      512,
      256,
      AudioContextStateCode.SUSPENDED,
    )
    Atomics.store(hdr2, AudioHeaderWord.GUEST_INDEX, 512)
    // Initialize mixer so triggerProcessorError fires on the active AudioWorkletNode.
    const initPort = grant2.attachThread()
    initPort.port.close()
    await harness2.owner.resume()
    harness2.setContextState(AudioContextStateName.SUSPENDED)
    // Trigger lazy mixer creation by opening a second temporary grant.
    const helperGrant = harness2.owner.grant({ playback: true, slotBytes: 16 * 1024 })
    const helperHdr = new Int32Array(
      helperGrant.connection.slots[0]!.buffer,
      0,
      AUDIO_HEADER_BYTES / 4,
    )
    Atomics.store(helperHdr, AudioHeaderWord.SLOT_STATE, AudioSlotState.OPENING)
    helperGrant.connection.port.postMessage({
      type: AudioGuestMessageType.OPEN,
      slotIndex: 0,
      generation: 1,
      direction: AudioDirection.PLAYBACK,
      channels: 2,
      sampleRate: 48_000,
      ringFrames: 0,
      flags: 0,
    })
    await waitUntil(
      () => Atomics.load(helperHdr, AudioHeaderWord.OPEN_STATUS) !== AudioOpenStatus.PENDING,
    )

    const thread2 = grant2.attachThread()
    const result2 = await runWaitWorker(
      { ...grant2.connection, port: thread2.port },
      packAudioStreamId(0, 1),
      128,
      async () => {
        await Bun.sleep(15)
        harness2.triggerProcessorError()
      },
    )
    expect(result2).toBe(AUDIO_ERRNO.IO)

    // Subsequent open() after processorerror returns -EIO immediately without hanging!
    const postFaultGrant = harness2.owner.grant({ playback: true, slotBytes: 16 * 1024 })
    const postFaultMem = new WebAssembly.Memory({ initial: 1 })
    const postFaultGuest = createAudioGuest(
      postFaultGrant.connection,
      () => postFaultMem,
      () => {},
    )
    const postFaultApi = postFaultGuest.imports[
      WasmImportModule.RuntimeAudio
    ] as unknown as AudioImportTable
    writeOpenDesc(postFaultMem, 0, {
      direction: AudioDirection.PLAYBACK,
      channels: 2,
      sampleRate: 48_000,
      ringFrames: 0,
      flags: AudioOpenFlag.NONE,
    })
    expect(postFaultApi.open(0, 64)).toBe(AUDIO_ERRNO.IO)

    // Also verify a second open on a free slot of an existing grant after processorerror returns -EIO without hanging!
    const existingGrantMem = new WebAssembly.Memory({ initial: 1 })
    const existingThread = grant2.attachThread()
    const existingGuest = createAudioGuest(
      { ...grant2.connection, port: existingThread.port },
      () => existingGrantMem,
      () => {},
    )
    const existingApi = existingGuest.imports[
      WasmImportModule.RuntimeAudio
    ] as unknown as AudioImportTable
    Atomics.store(hdr2, AudioHeaderWord.SLOT_STATE, AudioSlotState.FREE)
    writeOpenDesc(existingGrantMem, 0, {
      direction: AudioDirection.PLAYBACK,
      channels: 2,
      sampleRate: 48_000,
      ringFrames: 0,
      flags: AudioOpenFlag.NONE,
    })
    expect(existingApi.open(0, 64)).toBe(AUDIO_ERRNO.IO)

    postFaultGuest.dispose()
    existingGuest.detach()
    postFaultGrant.dispose()
    helperGrant.dispose()
    grant2.dispose()
    await Promise.all([postFaultGrant.retired(), helperGrant.retired(), grant2.retired()])
    await harness2.owner.dispose()
  })

  test("two concurrent live Workers on one grant overlap open/write, cross-thread close, and generation-2 reuse", async () => {
    const harness = createFakeAudioHarness()
    const grant = harness.owner.grant({ playback: true, slotBytes: 16 * 1024 })
    const threadA = grant.attachThread()
    const threadB = grant.attachThread()
    const workerA = await spawnAudioSessionWorker(grant.connection, threadA.port)
    const workerB = await spawnAudioSessionWorker(grant.connection, threadB.port)
    try {
      // Both Worker A and Worker B stay alive concurrently across open, write, close, and reuse!
      const opened = await workerA.call({
        op: "open",
        direction: AudioDirection.PLAYBACK,
        channels: 2,
      })
      expect(opened.openErr).toBe(AUDIO_ERRNO.OK)
      const gen1Id = Number(opened.streamId)
      expect(gen1Id).toBe(packAudioStreamId(0, 1))
      expect(harness.engine()!.attachedPlaybackCount).toBe(1)

      // Live Worker B writes to Worker A's open stream and closes it while Worker A stays alive.
      const wroteB = await workerB.call({ op: "write", streamId: gen1Id, frames: 256 })
      expect(wroteB.written).toBe(256)
      const closedB = await workerB.call({ op: "close", streamId: gen1Id })
      expect(closedB.closeErr).toBe(AUDIO_ERRNO.OK)

      const hdr = new Int32Array(grant.connection.slots[0]!.buffer, 0, AUDIO_HEADER_BYTES / 4)
      await waitUntil(
        () =>
          Atomics.load(hdr, AudioHeaderWord.SLOT_STATE) === AudioSlotState.FREE &&
          Atomics.load(hdr, AudioHeaderWord.GENERATION) === 2,
      )
      expect(harness.engine()!.attachedPlaybackCount).toBe(0)

      // Still-live Worker A opens generation 2; still-live Worker B's stale close(gen1) returns -EBADF!
      const reopened = await workerA.call({
        op: "open",
        direction: AudioDirection.PLAYBACK,
        channels: 2,
      })
      expect(reopened.openErr).toBe(AUDIO_ERRNO.OK)
      expect(reopened.streamId).toBe(packAudioStreamId(0, 2))

      const staleClose = await workerB.call({ op: "close", streamId: gen1Id })
      expect(staleClose.closeErr).toBe(AUDIO_ERRNO.BADF)
      expect(Atomics.load(hdr, AudioHeaderWord.SLOT_STATE)).toBe(AudioSlotState.OPEN)

      await workerA.call({ op: "detach" })
      await workerB.call({ op: "detach" })
    } finally {
      workerA.terminate()
      workerB.terminate()
      threadA.revoke()
      threadB.revoke()
    }

    grant.dispose()
    await grant.retired()
    await harness.owner.dispose()
  })

  test("failed capture open after worklet attach clears stale mic samples and counters before generation-2 reuse", async () => {
    const harness = createFakeAudioHarness({ detachTimeoutMs: 40 })
    const grant = harness.owner.grant({ capture: true, slotBytes: 16 * 1024 })
    const ring = new AudioPcmRing(grant.connection.slots[0]!.buffer)
    const thread = grant.attachThread()
    const worker = await spawnAudioSessionWorker(grant.connection, thread.port)

    try {
      // Withhold ATTACH_ACK while letting worklet attach and render 128 mono frames at 0.75.
      harness.setWithholdAttachAck(true)
      const failedOpenPromise = worker.call({
        op: "open",
        direction: AudioDirection.CAPTURE,
        channels: 1,
      })
      await waitUntil(() => harness.engine()?.attachedCaptureCount === 1)
      harness.renderQuantum([[new Float32Array(128).fill(0.75)]])
      expect(ring.availableFrames()).toBe(128)
      expect(ring.framesProcessed()).toBe(128n)

      // Attach times out, DETACH_ACK succeeds -> owner resets detached ring -> guest returns -EIO.
      const firstOpen = await failedOpenPromise
      expect(firstOpen.openErr).toBe(AUDIO_ERRNO.IO)

      // Reopen generation 2 -> ring must be completely empty (0 available, 0 processed, zeroed PCM)!
      harness.setWithholdAttachAck(false)
      const secondOpen = await worker.call({
        op: "open",
        direction: AudioDirection.CAPTURE,
        channels: 1,
      })
      expect(secondOpen.openErr).toBe(AUDIO_ERRNO.OK)
      const gen2Id = Number(secondOpen.streamId)
      expect(gen2Id).toBe(packAudioStreamId(0, 2))

      const st = await worker.call({ op: "status", streamId: gen2Id })
      expect(st.statusErr).toBe(AUDIO_ERRNO.OK)
      expect(st.availableFrames).toBe(0)
      expect(st.framesProcessed).toBe(0n)
      const readRes = await worker.call({ op: "read", streamId: gen2Id, frames: 1 })
      expect(readRes.read).toBe(AUDIO_ERRNO.AGAIN)
      expect(ring.pcmBytes.every((byte) => byte === 0)).toBe(true)

      await worker.call({ op: "detach" })
    } finally {
      worker.terminate()
      thread.revoke()
    }

    grant.dispose()
    await grant.retired()
    await harness.owner.dispose()
  })

  test("real Worker pending capture open returns -EIO when processorerror precedes getUserMedia rejection", async () => {
    let rejectMedia!: (error: unknown) => void
    const harness = createFakeAudioHarness({
      getUserMedia: () =>
        new Promise((_resolve, reject) => {
          rejectMedia = reject
        }),
    })

    // Warm up shared mixer so triggerProcessorError fires on active AudioWorkletNode.
    const warmup = harness.owner.grant({ playback: true, slotBytes: 16 * 1024 })
    const warmHdr = new Int32Array(warmup.connection.slots[0]!.buffer, 0, AUDIO_HEADER_BYTES / 4)
    Atomics.store(warmHdr, AudioHeaderWord.SLOT_STATE, AudioSlotState.OPENING)
    warmup.connection.port.postMessage({
      type: AudioGuestMessageType.OPEN,
      slotIndex: 0,
      generation: 1,
      direction: AudioDirection.PLAYBACK,
      channels: 2,
      sampleRate: 48_000,
      ringFrames: 0,
      flags: 0,
    })
    await waitUntil(
      () => Atomics.load(warmHdr, AudioHeaderWord.OPEN_STATUS) === AudioOpenStatus.READY,
    )

    const grant = harness.owner.grant({ capture: true, slotBytes: 16 * 1024 })
    const hdr = new Int32Array(grant.connection.slots[0]!.buffer, 0, AUDIO_HEADER_BYTES / 4)
    const thread = grant.attachThread()
    const worker = await spawnAudioSessionWorker(grant.connection, thread.port)

    try {
      const openPromise = worker.call({
        op: "open",
        direction: AudioDirection.CAPTURE,
        channels: 1,
      })
      await waitUntil(() => harness.stats.getUserMediaCalls === 1)

      // Trigger processorerror (-EIO), then immediately reject getUserMedia (-EACCES).
      harness.triggerProcessorError()
      rejectMedia(new DOMException("Denied", "NotAllowedError"))

      const result = await openPromise
      expect(result.openErr).toBe(AUDIO_ERRNO.IO)
      expect(Atomics.load(hdr, AudioHeaderWord.OPEN_STATUS)).toBe(AUDIO_ERRNO.IO)
    } finally {
      worker.terminate()
      thread.revoke()
    }

    grant.dispose()
    warmup.dispose()
    await Promise.all([grant.retired(), warmup.retired()])
    await harness.owner.dispose()
  })
})

/** Two threads of one image. The first has had its only playback open interrupted. */
async function cancelledOpen() {
  const harness = createFakeAudioHarness()
  // An open stream has started the mixer, so it can fault.
  const other = harness.owner.grant({ playback: true })
  expect(await openSlotThroughPort(other, 0, AudioDirection.PLAYBACK)).toBe(AudioOpenStatus.READY)
  const grant = harness.owner.grant({ playback: true })
  const memory = new WebAssembly.Memory({ initial: 1 })
  writeOpenDesc(memory, 0, {
    direction: AudioDirection.PLAYBACK,
    channels: 2,
    sampleRate: 48_000,
    ringFrames: 0,
    flags: AudioOpenFlag.NONE,
  })
  /** Runs where a wait checks for signals, and says whether one is pending. */
  const poll = { signalled: () => true, live: () => {} }
  const connect = (interruptPending: () => boolean, live: () => void) => {
    const { port } = grant.attachThread()
    const guest = createAudioGuest({ ...grant.connection, port }, () => memory, live, {
      interruptPending,
    })
    const api = guest.imports[WasmImportModule.RuntimeAudio] as unknown as AudioImportTable
    return () => api.open(0, 64)
  }
  const open = connect(
    () => poll.signalled(),
    () => poll.live(),
  )
  const sibling = connect(
    () => false,
    () => {},
  )
  const header = new Int32Array(grant.connection.slots[0]!.buffer, 0, AUDIO_HEADER_BYTES / 4)
  expect(open()).toBe(AUDIO_ERRNO.INTR)
  return { harness, grant, poll, open, sibling, header }
}

test("a thread waits only for its own cancelled audio open", async () => {
  const { harness, grant, poll, open, sibling, header } = await cancelledOpen()
  // The page cannot run between these calls, so the cancellation stays pending.
  expect(open()).toBe(AUDIO_ERRNO.INTR)
  expect(sibling()).toBe(AUDIO_ERRNO.MFILE)

  let stopped = false
  poll.live = () => {
    if (stopped) throw new Error("stopped")
  }
  poll.signalled = () => {
    stopped = true
    return false
  }
  expect(open).toThrow("stopped")
  stopped = false

  poll.signalled = () => {
    grant.dispose()
    return false
  }
  expect(open()).toBe(AUDIO_ERRNO.PIPE)
  expect(Atomics.load(header, AudioHeaderWord.GUEST_LOCK)).toBe(AudioLockState.FREE)
  await grant.retired()
  await harness.owner.dispose()
})

test("the page wakes a waiting audio open when it recycles the cancelled slot", async () => {
  const { harness, header } = await cancelledOpen()
  const seen = Atomics.load(header, AudioHeaderWord.WAKE)
  const woken = Atomics.waitAsync(header, AudioHeaderWord.WAKE, seen, 5000)
  expect(await woken.value).toBe("ok")
  expect(Atomics.load(header, AudioHeaderWord.SLOT_STATE)).toBe(AudioSlotState.FREE)
  await harness.owner.dispose()
})

test("a retired slot or a mixer fault ends the wait for a cancelled audio open", async () => {
  const retired = await cancelledOpen()
  retired.poll.signalled = () => {
    Atomics.store(retired.header, AudioHeaderWord.SLOT_STATE, AudioSlotState.RETIRED)
    return false
  }
  expect(retired.open()).toBe(AUDIO_ERRNO.MFILE)
  await retired.harness.owner.dispose()

  const faulted = await cancelledOpen()
  faulted.poll.signalled = () => {
    faulted.harness.triggerProcessorError()
    return false
  }
  expect(faulted.open()).toBe(AUDIO_ERRNO.IO)
  await faulted.harness.owner.dispose()
})
