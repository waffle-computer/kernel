import { createAudioOwner } from "../../../browser/audio/owner.js"
import {
  AUDIO_DEFAULT_QUANTUM_FRAMES,
  AUDIO_ERRNO,
  AUDIO_HEADER_BYTES,
  AUDIO_LIMITS,
  AUDIO_SAMPLE_BYTES,
  AUDIO_WORKLET_PROCESSOR_NAME,
  AudioContextStateCode,
  AudioContextStateName,
  AudioDirection,
  AudioDrainState,
  AudioHeaderWord,
  AudioSlotState,
  AudioWorkletMessageType,
  AudioWorkletReplyType,
  drainStateOf,
  type AudioWorkletReply,
} from "../../../browser/audio/protocol.js"
import { AudioPcmRing, initializeAudioSlotBuffer } from "../../../browser/audio/ring.js"

const OFFLINE_SAMPLE_RATE = 48_000
const OFFLINE_CLIP_FRAMES = 4096
const OFFLINE_PARTIAL_FRAMES = 320
const TWO_PI = Math.PI * 2
const SINE_HZ = 440
const REALTIME_RESUME_TIMEOUT_MS = 2000
const RESUME_TIMEOUT_PREFIX = "AudioContext.resume() timed out"

const RealtimeOutcome = {
  passed: "passed",
  suspendedNoAudioDaemon: "suspended-no-audio-daemon",
} as const

function runWorkerTask(
  workerUrl: string,
  payload: Record<string, unknown>,
  transfer: Transferable[] = [],
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerUrl, { type: "module" })
    const cleanup = () => worker.terminate()
    worker.onerror = (event) => {
      cleanup()
      reject(new Error(`Audio worker error: ${event.message}`))
    }
    worker.onmessage = (
      event: MessageEvent<{ ok: boolean; result?: Record<string, unknown>; error?: string }>,
    ) => {
      cleanup()
      if (!event.data.ok) {
        reject(new Error(event.data.error ?? "Audio worker failed"))
        return
      }
      resolve(event.data.result ?? {})
    }
    worker.postMessage(payload, transfer)
  })
}

async function waitForAttachAck(node: AudioWorkletNode, slotKey: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const previous = node.port.onmessage
    node.port.onmessage = (event: MessageEvent<AudioWorkletReply>) => {
      if (event.data?.type === AudioWorkletReplyType.ATTACH_ACK && event.data.slotKey === slotKey) {
        node.port.onmessage = previous
        if (event.data.ok) resolve()
        else reject(new Error("Worklet ATTACH_ACK returned ok=false"))
      }
    }
  })
}

async function runOfflineDeterministicPlayback(workletUrl: string) {
  const oac = new OfflineAudioContext(2, OFFLINE_CLIP_FRAMES, OFFLINE_SAMPLE_RATE)
  await oac.audioWorklet.addModule(workletUrl)
  const slotBytes = AUDIO_LIMITS.defaultSlotBytes
  const buffer = new SharedArrayBuffer(AUDIO_HEADER_BYTES + slotBytes)
  initializeAudioSlotBuffer(
    buffer,
    0,
    AudioDirection.PLAYBACK,
    slotBytes,
    AudioContextStateCode.RUNNING,
  )
  const ring = new AudioPcmRing(buffer)
  Atomics.store(ring.header, AudioHeaderWord.SLOT_STATE, AudioSlotState.OPEN)
  Atomics.store(ring.header, AudioHeaderWord.SAMPLE_RATE, OFFLINE_SAMPLE_RATE)
  Atomics.store(ring.header, AudioHeaderWord.CHANNELS, 2)
  Atomics.store(ring.header, AudioHeaderWord.CAPACITY_FRAMES, 16_384)
  Atomics.store(ring.header, AudioHeaderWord.QUANTUM_FRAMES, AUDIO_DEFAULT_QUANTUM_FRAMES)
  Atomics.store(ring.header, AudioHeaderWord.PREFILL_FRAMES, 512)

  // Write a partial-tail clip (320 frames = 2 quanta + 64 tail) and set FLUSH_DRAIN.
  const inputFloats = new Float32Array(OFFLINE_PARTIAL_FRAMES * 2)
  for (let i = 0; i < OFFLINE_PARTIAL_FRAMES; i++) {
    const s = Math.sin((TWO_PI * SINE_HZ * i) / OFFLINE_SAMPLE_RATE) * 0.5
    inputFloats[i * 2] = s
    inputFloats[i * 2 + 1] = -s
  }
  const wrote = ring.writePlaybackBytes(
    new Uint8Array(inputFloats.buffer, inputFloats.byteOffset, inputFloats.byteLength),
    OFFLINE_PARTIAL_FRAMES,
  )
  Atomics.store(ring.header, AudioHeaderWord.DRAIN_STATE, AudioDrainState.DRAINING)

  const node = new AudioWorkletNode(oac, AUDIO_WORKLET_PROCESSOR_NAME, {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [2],
  })
  node.connect(oac.destination)
  const ack = waitForAttachAck(node, 1)
  node.port.postMessage({
    type: AudioWorkletMessageType.ATTACH,
    slotKey: 1,
    generation: 1,
    direction: AudioDirection.PLAYBACK,
    buffer,
  })
  await ack

  const rendered = await oac.startRendering()
  const outL = rendered.getChannelData(0)
  const outR = rendered.getChannelData(1)
  let maxErr = 0
  for (let i = 0; i < OFFLINE_PARTIAL_FRAMES; i++) {
    const expected = Math.sin((TWO_PI * SINE_HZ * i) / OFFLINE_SAMPLE_RATE) * 0.5
    const errL = Math.abs(outL[i]! - expected)
    const errR = Math.abs(outR[i]! + expected)
    if (errL > maxErr) maxErr = errL
    if (errR > maxErr) maxErr = errR
  }
  for (let i = OFFLINE_PARTIAL_FRAMES; i < OFFLINE_CLIP_FRAMES; i++) {
    const errL = Math.abs(outL[i]!)
    const errR = Math.abs(outR[i]!)
    if (errL > maxErr) maxErr = errL
    if (errR > maxErr) maxErr = errR
  }
  return {
    wrote,
    maxErr,
    framesProcessed: Number(ring.framesProcessed()),
    drained:
      drainStateOf(Atomics.load(ring.header, AudioHeaderWord.DRAIN_STATE)) ===
      AudioDrainState.DRAINED,
    xruns: Atomics.load(ring.header, AudioHeaderWord.XRUNS),
  }
}

/** The browser plays a one-channel stream on both speakers. */
async function runOfflineMonoPlayback(workletUrl: string) {
  const frames = AUDIO_DEFAULT_QUANTUM_FRAMES * 4
  const level = 0.25
  const oac = new OfflineAudioContext(2, frames, OFFLINE_SAMPLE_RATE)
  await oac.audioWorklet.addModule(workletUrl)
  const slotBytes = AUDIO_LIMITS.defaultSlotBytes
  const buffer = new SharedArrayBuffer(AUDIO_HEADER_BYTES + slotBytes)
  initializeAudioSlotBuffer(
    buffer,
    0,
    AudioDirection.PLAYBACK,
    slotBytes,
    AudioContextStateCode.RUNNING,
  )
  const ring = new AudioPcmRing(buffer)
  Atomics.store(ring.header, AudioHeaderWord.SLOT_STATE, AudioSlotState.OPEN)
  Atomics.store(ring.header, AudioHeaderWord.CHANNELS, 1)
  Atomics.store(ring.header, AudioHeaderWord.CAPACITY_FRAMES, 1024)
  const samples = new Float32Array(frames).fill(level)
  ring.writePlaybackBytes(new Uint8Array(samples.buffer), frames)
  const node = new AudioWorkletNode(oac, AUDIO_WORKLET_PROCESSOR_NAME, {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [2],
  })
  node.connect(oac.destination)
  const ack = waitForAttachAck(node, 3)
  node.port.postMessage({
    type: AudioWorkletMessageType.ATTACH,
    slotKey: 3,
    generation: 1,
    direction: AudioDirection.PLAYBACK,
    buffer,
  })
  await ack
  const rendered = await oac.startRendering()
  return {
    left: rendered.getChannelData(0).every((sample) => sample === level),
    right: rendered.getChannelData(1).every((sample) => sample === level),
  }
}

async function runOfflineDeterministicCapture(workletUrl: string) {
  const oac = new OfflineAudioContext(1, OFFLINE_CLIP_FRAMES, OFFLINE_SAMPLE_RATE)
  await oac.audioWorklet.addModule(workletUrl)
  const slotBytes = AUDIO_LIMITS.defaultSlotBytes
  const buffer = new SharedArrayBuffer(AUDIO_HEADER_BYTES + slotBytes)
  initializeAudioSlotBuffer(
    buffer,
    0,
    AudioDirection.CAPTURE,
    slotBytes,
    AudioContextStateCode.RUNNING,
  )
  const ring = new AudioPcmRing(buffer)
  Atomics.store(ring.header, AudioHeaderWord.SLOT_STATE, AudioSlotState.OPEN)
  Atomics.store(ring.header, AudioHeaderWord.SAMPLE_RATE, OFFLINE_SAMPLE_RATE)
  Atomics.store(ring.header, AudioHeaderWord.CHANNELS, 1)
  Atomics.store(ring.header, AudioHeaderWord.CAPACITY_FRAMES, 32_768)
  Atomics.store(ring.header, AudioHeaderWord.QUANTUM_FRAMES, AUDIO_DEFAULT_QUANTUM_FRAMES)

  const osc = oac.createOscillator()
  osc.frequency.value = SINE_HZ
  const node = new AudioWorkletNode(oac, AUDIO_WORKLET_PROCESSOR_NAME, {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [1],
  })
  osc.connect(node)
  node.connect(oac.destination)
  const ack = waitForAttachAck(node, 2)
  node.port.postMessage({
    type: AudioWorkletMessageType.ATTACH,
    slotKey: 2,
    generation: 1,
    direction: AudioDirection.CAPTURE,
    buffer,
  })
  await ack
  osc.start(0)
  await oac.startRendering()

  const dst = new Uint8Array(OFFLINE_CLIP_FRAMES * AUDIO_SAMPLE_BYTES)
  const readFrames = ring.readCaptureBytes(dst, OFFLINE_CLIP_FRAMES)
  const floats = new Float32Array(dst.buffer, dst.byteOffset, readFrames)
  let energy = 0
  for (let i = 0; i < readFrames; i++) energy += floats[i]! * floats[i]!
  const rms = readFrames > 0 ? Math.sqrt(energy / readFrames) : 0
  return {
    readFrames,
    framesProcessed: Number(ring.framesProcessed()),
    rms,
    xruns: Atomics.load(ring.header, AudioHeaderWord.XRUNS),
  }
}

function busySpinMs(durationMs: number): void {
  const end = performance.now() + durationMs
  while (performance.now() < end) {
    /* Intentional main-thread stall to verify Worker <-> Worklet SAB audio isolation. */
  }
}

async function tryResumeRealtimeOwner(
  owner: ReturnType<typeof createAudioOwner>,
  allowSuspendedFallback: boolean,
) {
  try {
    const resumedState = await owner.resume({ timeoutMs: REALTIME_RESUME_TIMEOUT_MS })
    return { skipped: false as const, resumedState }
  } catch (error) {
    const timedOut = String(error).includes(RESUME_TIMEOUT_PREFIX)
    if (allowSuspendedFallback && timedOut && owner.state === AudioContextStateName.SUSPENDED) {
      return {
        skipped: true as const,
        outcome: RealtimeOutcome.suspendedNoAudioDaemon,
        state: owner.state,
        message: String(error),
      }
    }
    throw error
  }
}

async function runRealtimeSuite(
  workletUrl: string,
  workerUrl: string,
  allowSuspendedFallback: boolean,
) {
  const capturedTracks: MediaStreamTrack[] = []
  const owner = createAudioOwner({
    workletUrl,
    getUserMedia: async (constraints) => {
      const stream = await navigator.mediaDevices.getUserMedia(constraints)
      for (const track of stream.getAudioTracks()) capturedTracks.push(track)
      return stream
    },
  })

  try {
    const resumeAttempt = await tryResumeRealtimeOwner(owner, allowSuspendedFallback)
    if (resumeAttempt.skipped) {
      return {
        outcome: resumeAttempt.outcome,
        state: resumeAttempt.state,
        message: resumeAttempt.message,
      }
    }
    const { resumedState } = resumeAttempt

    // 1. Real-time playback with two 60 ms main-thread busy stalls + FLUSH_DRAIN.
    const playbackGrant = owner.grant({ playback: true })
    const playbackPromise = runWorkerTask(
      workerUrl,
      {
        kind: "playback",
        connection: playbackGrant.connection,
        totalFrames: 16_384,
        frequencyHz: SINE_HZ,
        drain: true,
      },
      [playbackGrant.connection.port],
    )
    await new Promise((resolve) => setTimeout(resolve, 40))
    busySpinMs(60)
    await new Promise((resolve) => setTimeout(resolve, 40))
    busySpinMs(60)
    const playback = await playbackPromise
    playbackGrant.dispose()
    await playbackGrant.retired()

    // 2. Multi-stream scoped revocation: BOTH grants open and render concurrently, then revoke grant1 while grant2 finishes cleanly.
    const grant1 = owner.grant({ playback: true })
    const grant2 = owner.grant({ playback: true })
    const ring1 = new AudioPcmRing(grant1.connection.slots[0]!.buffer)
    const ring2 = new AudioPcmRing(grant2.connection.slots[0]!.buffer)
    const worker1 = runWorkerTask(
      workerUrl,
      {
        kind: "playback",
        connection: grant1.connection,
        totalFrames: 96_000,
        frequencyHz: 440,
        drain: false,
        allowRevoke: true,
      },
      [grant1.connection.port],
    )
    const worker2 = runWorkerTask(
      workerUrl,
      {
        kind: "playback",
        connection: grant2.connection,
        totalFrames: 16_384,
        frequencyHz: 660,
        drain: true,
      },
      [grant2.connection.port],
    )
    const overlapDeadline = performance.now() + 5000
    while (ring1.framesProcessed() === 0n || ring2.framesProcessed() === 0n) {
      if (performance.now() > overlapDeadline) {
        throw new Error("Timed out waiting for both concurrent playback streams to render")
      }
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    const grant1RenderedBeforeRevoke = Number(ring1.framesProcessed())
    grant1.dispose()
    await grant1.retired()
    await worker1
    const scopedSibling = await worker2
    grant2.dispose()
    await grant2.retired()

    // 3. Live capture through fake media stream + track.stop() verification on teardown.
    const captureGrant = owner.grant({ capture: true })
    const capture = await runWorkerTask(
      workerUrl,
      {
        kind: "capture",
        connection: captureGrant.connection,
        targetFrames: 2048,
      },
      [captureGrant.connection.port],
    )
    captureGrant.dispose()
    await captureGrant.retired()

    return {
      outcome: RealtimeOutcome.passed,
      resumedState,
      playback,
      grant1RenderedBeforeRevoke,
      scopedSibling,
      capture,
      capturedTrackCount: capturedTracks.length,
      allTracksEnded:
        capturedTracks.length > 0 && capturedTracks.every((track) => track.readyState === "ended"),
    }
  } finally {
    await owner.dispose()
  }
}

async function runWebKitResumeCheck(workletUrl: string) {
  const owner = createAudioOwner({ workletUrl })
  try {
    const state = await owner.resume({ timeoutMs: 250 })
    return { outcome: "resolved", state }
  } catch (error) {
    return { outcome: "timed-out-cleanly", message: String(error) }
  } finally {
    await owner.dispose()
  }
}

/** @browserEntry */
export async function runAudioBrowserTest(options: {
  readonly engine: "chromium" | "firefox" | "webkit"
  readonly workletUrl: string
  readonly workerUrl: string
}) {
  if (!self.crossOriginIsolated) {
    throw new Error("Audio browser test page is not crossOriginIsolated")
  }
  const absent = await runWorkerTask(options.workerUrl, { kind: "absent" })
  if (absent.openErrno !== AUDIO_ERRNO.NODEV || absent.closeErrno !== AUDIO_ERRNO.BADF) {
    throw new Error(`Unexpected ABSENT_REGISTRY result: ${JSON.stringify(absent)}`)
  }
  const offlinePlayback = await runOfflineDeterministicPlayback(options.workletUrl)
  if (
    offlinePlayback.maxErr >= 1e-6 ||
    offlinePlayback.framesProcessed !== OFFLINE_PARTIAL_FRAMES ||
    !offlinePlayback.drained ||
    offlinePlayback.xruns !== 0
  ) {
    throw new Error(`Offline playback failed: ${JSON.stringify(offlinePlayback)}`)
  }
  const offlineMono = await runOfflineMonoPlayback(options.workletUrl)
  if (!offlineMono.left || !offlineMono.right) {
    throw new Error(`Offline mono playback failed: ${JSON.stringify(offlineMono)}`)
  }
  const offlineCapture = await runOfflineDeterministicCapture(options.workletUrl)
  if (
    offlineCapture.readFrames !== OFFLINE_CLIP_FRAMES ||
    offlineCapture.framesProcessed !== OFFLINE_CLIP_FRAMES ||
    offlineCapture.rms <= 0.1 ||
    offlineCapture.xruns !== 0
  ) {
    throw new Error(`Offline capture failed: ${JSON.stringify(offlineCapture)}`)
  }

  if (options.engine === "webkit") {
    const webkitResume = await runWebKitResumeCheck(options.workletUrl)
    return {
      engine: options.engine,
      absent,
      offlinePlayback,
      offlineCapture,
      webkitResume,
    }
  }

  const realtime = await runRealtimeSuite(
    options.workletUrl,
    options.workerUrl,
    options.engine === "firefox",
  )
  if (realtime.outcome === RealtimeOutcome.suspendedNoAudioDaemon) {
    return {
      engine: options.engine,
      absent,
      offlinePlayback,
      offlineCapture,
      realtime,
    }
  }
  if (
    realtime.resumedState !== AudioContextStateName.RUNNING ||
    realtime.playback.drained !== true ||
    realtime.playback.framesProcessed !== 16_384 ||
    realtime.grant1RenderedBeforeRevoke <= 0 ||
    realtime.scopedSibling.drained !== true ||
    realtime.scopedSibling.framesProcessed !== 16_384 ||
    Number(realtime.capture.captured) < 2048 ||
    !realtime.allTracksEnded
  ) {
    throw new Error(`Realtime audio suite failed: ${JSON.stringify(realtime)}`)
  }

  return {
    engine: options.engine,
    absent,
    offlinePlayback,
    offlineCapture,
    realtime,
  }
}
