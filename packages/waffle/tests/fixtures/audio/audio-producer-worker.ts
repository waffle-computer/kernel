import { WasmImportModule } from "../../../memory/wasm-format.js"
import { createAbsentAudioGuest, createAudioGuest } from "../../../browser/audio/guest.js"
import {
  AUDIO_ERRNO,
  AudioControlOp,
  AudioDirection,
  AudioOpenDescLayout,
  AudioOpenFlag,
  AudioOpenOutLayout,
  AudioStatusFlag,
  AudioStatusOutLayout,
  AudioWaitFlag,
  type AudioConnection,
} from "../../../browser/audio/protocol.js"

interface AudioImportTable {
  open(descPtr: number, outPtr: number): number
  write(id: number, pcmPtr: number, frames: number): number
  read(id: number, pcmPtr: number, frames: number): number
  wait(id: number, minFrames: number, timeoutNs: bigint, flags: number): number
  status(id: number, outPtr: number): number
  control(id: number, op: number, arg: number): number
  close(id: number): number
}

type WorkerRequest =
  | {
      readonly kind: "playback"
      readonly connection: AudioConnection
      readonly totalFrames: number
      readonly frequencyHz: number
      readonly drain: boolean
      readonly allowRevoke?: boolean
    }
  | {
      readonly kind: "capture"
      readonly connection: AudioConnection
      readonly targetFrames: number
    }
  | {
      readonly kind: "absent"
    }

const DESC_PTR = 0
const OUT_PTR = 64
const STATUS_PTR = 128
const PCM_PTR = 256
const CHUNK_FRAMES = 128
const STEREO_CHANNELS = 2
const TWO_PI = Math.PI * 2
const WAIT_TIMEOUT_NS = 5_000_000_000n

function writeOpenDesc(
  memory: WebAssembly.Memory,
  direction: AudioDirection,
  channels: number,
  sampleRate: number,
): void {
  const view = new DataView(memory.buffer, DESC_PTR, AudioOpenDescLayout.BYTE_LENGTH)
  view.setUint32(AudioOpenDescLayout.DIRECTION, direction, true)
  view.setUint32(AudioOpenDescLayout.CHANNELS, channels, true)
  view.setUint32(AudioOpenDescLayout.SAMPLE_RATE, sampleRate, true)
  view.setUint32(AudioOpenDescLayout.RING_FRAMES, 0, true)
  view.setUint32(AudioOpenDescLayout.FLAGS, AudioOpenFlag.NONE, true)
}

function readOpenOut(memory: WebAssembly.Memory) {
  const view = new DataView(memory.buffer, OUT_PTR, AudioOpenOutLayout.BYTE_LENGTH)
  return {
    streamId: view.getUint32(AudioOpenOutLayout.STREAM_ID, true),
    sampleRate: view.getUint32(AudioOpenOutLayout.SAMPLE_RATE, true),
    channels: view.getUint32(AudioOpenOutLayout.CHANNELS, true),
    capacityFrames: view.getUint32(AudioOpenOutLayout.CAPACITY_FRAMES, true),
  }
}

function readStatus(memory: WebAssembly.Memory) {
  const view = new DataView(memory.buffer, STATUS_PTR, AudioStatusOutLayout.BYTE_LENGTH)
  return {
    contextState: view.getUint32(AudioStatusOutLayout.CONTEXT_STATE, true),
    availableFrames: view.getUint32(AudioStatusOutLayout.AVAILABLE_FRAMES, true),
    freeFrames: view.getUint32(AudioStatusOutLayout.FREE_FRAMES, true),
    xruns: view.getUint32(AudioStatusOutLayout.XRUNS, true),
    outputLatencyUs: view.getUint32(AudioStatusOutLayout.OUTPUT_LATENCY_US, true),
    flags: view.getUint32(AudioStatusOutLayout.FLAGS, true),
    framesProcessed: Number(view.getBigUint64(AudioStatusOutLayout.FRAMES_PROCESSED, true)),
  }
}

function fillStereoSine(
  memory: WebAssembly.Memory,
  batch: number,
  written: number,
  frequencyHz: number,
  sampleRate: number,
): void {
  const floats = new Float32Array(memory.buffer, PCM_PTR, batch * STEREO_CHANNELS)
  for (let i = 0; i < batch; i++) {
    const sample = Math.sin((TWO_PI * frequencyHz * (written + i)) / sampleRate) * 0.25
    floats[i * 2] = sample
    floats[i * 2 + 1] = sample
  }
}

function writeAllPlaybackFrames(
  api: AudioImportTable,
  memory: WebAssembly.Memory,
  streamId: number,
  sampleRate: number,
  totalFrames: number,
  frequencyHz: number,
  allowRevoke: boolean,
): { readonly written: number; readonly revoked: boolean } {
  let written = 0
  while (written < totalFrames) {
    const remaining = totalFrames - written
    const batch = remaining < CHUNK_FRAMES ? remaining : CHUNK_FRAMES
    fillStereoSine(memory, batch, written, frequencyHz, sampleRate)
    const res = api.write(streamId, PCM_PTR, batch)
    if (res === AUDIO_ERRNO.AGAIN) {
      const waited = api.wait(
        streamId,
        CHUNK_FRAMES,
        WAIT_TIMEOUT_NS,
        AudioWaitFlag.WAIT_FOR_RESUME,
      )
      if (allowRevoke && waited === AUDIO_ERRNO.PIPE) return { written, revoked: true }
      if (waited !== AUDIO_ERRNO.OK) throw new Error(`playback wait failed: ${waited}`)
      continue
    }
    if (allowRevoke && res === AUDIO_ERRNO.PIPE) return { written, revoked: true }
    if (res < 0) throw new Error(`playback write failed: ${res}`)
    written += res
  }
  return { written, revoked: false }
}

function runPlayback(
  connection: AudioConnection,
  totalFrames: number,
  frequencyHz: number,
  drain: boolean,
  allowRevoke = false,
) {
  const memory = new WebAssembly.Memory({ initial: 2 })
  const guest = createAudioGuest(
    connection,
    () => memory,
    () => {},
  )
  const api = guest.imports[WasmImportModule.RuntimeAudio] as unknown as AudioImportTable
  try {
    writeOpenDesc(memory, AudioDirection.PLAYBACK, STEREO_CHANNELS, 48_000)
    const openErr = api.open(DESC_PTR, OUT_PTR)
    if (openErr !== AUDIO_ERRNO.OK) throw new Error(`playback open failed: ${openErr}`)
    const info = readOpenOut(memory)
    const writeOutcome = writeAllPlaybackFrames(
      api,
      memory,
      info.streamId,
      info.sampleRate,
      totalFrames,
      frequencyHz,
      allowRevoke,
    )
    if (drain && !writeOutcome.revoked) {
      const flushErr = api.control(info.streamId, AudioControlOp.FLUSH_DRAIN, 0)
      if (flushErr !== AUDIO_ERRNO.OK) throw new Error(`FLUSH_DRAIN failed: ${flushErr}`)
      const waitErr = api.wait(
        info.streamId,
        0,
        WAIT_TIMEOUT_NS,
        AudioWaitFlag.WAIT_DRAINED | AudioWaitFlag.WAIT_FOR_RESUME,
      )
      if (waitErr !== AUDIO_ERRNO.OK) throw new Error(`WAIT_DRAINED failed: ${waitErr}`)
    }
    api.status(info.streamId, STATUS_PTR)
    const st = readStatus(memory)
    const closeErr = api.close(info.streamId)
    if (closeErr !== AUDIO_ERRNO.OK && !(allowRevoke && closeErr === AUDIO_ERRNO.BADF)) {
      throw new Error(`playback close failed: ${closeErr}`)
    }
    return {
      sampleRate: info.sampleRate,
      written: writeOutcome.written,
      revoked: writeOutcome.revoked,
      framesProcessed: st.framesProcessed,
      xruns: st.xruns,
      drained: (st.flags & AudioStatusFlag.DRAINED) !== 0,
    }
  } finally {
    guest.dispose()
  }
}

function runCapture(connection: AudioConnection, targetFrames: number) {
  const memory = new WebAssembly.Memory({ initial: 2 })
  const guest = createAudioGuest(
    connection,
    () => memory,
    () => {},
  )
  const api = guest.imports[WasmImportModule.RuntimeAudio] as unknown as AudioImportTable
  try {
    writeOpenDesc(memory, AudioDirection.CAPTURE, 1, 48_000)
    const openErr = api.open(DESC_PTR, OUT_PTR)
    if (openErr !== AUDIO_ERRNO.OK) throw new Error(`capture open failed: ${openErr}`)
    const info = readOpenOut(memory)
    let captured = 0
    while (captured < targetFrames) {
      const waitErr = api.wait(
        info.streamId,
        CHUNK_FRAMES,
        WAIT_TIMEOUT_NS,
        AudioWaitFlag.WAIT_FOR_RESUME,
      )
      if (waitErr !== AUDIO_ERRNO.OK) throw new Error(`capture wait failed: ${waitErr}`)
      const got = api.read(info.streamId, PCM_PTR, CHUNK_FRAMES)
      if (got < 0) throw new Error(`capture read failed: ${got}`)
      captured += got
    }
    api.status(info.streamId, STATUS_PTR)
    const st = readStatus(memory)
    const closeErr = api.close(info.streamId)
    if (closeErr !== AUDIO_ERRNO.OK) throw new Error(`capture close failed: ${closeErr}`)
    return {
      sampleRate: info.sampleRate,
      captured,
      framesProcessed: st.framesProcessed,
      xruns: st.xruns,
    }
  } finally {
    guest.dispose()
  }
}

function runAbsent() {
  const memory = new WebAssembly.Memory({ initial: 1 })
  const guest = createAbsentAudioGuest(
    () => memory,
    () => {},
  )
  const api = guest.imports[WasmImportModule.RuntimeAudio] as unknown as AudioImportTable
  writeOpenDesc(memory, AudioDirection.PLAYBACK, STEREO_CHANNELS, 48_000)
  const openErrno = api.open(DESC_PTR, OUT_PTR)
  const closeErrno = api.close(16)
  guest.dispose()
  return { openErrno, closeErrno }
}

declare const self: DedicatedWorkerGlobalScope

self.onmessage = (event: MessageEvent<WorkerRequest>) => {
  try {
    const req = event.data
    if (req.kind === "playback") {
      self.postMessage({
        ok: true,
        result: runPlayback(
          req.connection,
          req.totalFrames,
          req.frequencyHz,
          req.drain,
          req.allowRevoke ?? false,
        ),
      })
      return
    }
    if (req.kind === "capture") {
      self.postMessage({ ok: true, result: runCapture(req.connection, req.targetFrames) })
      return
    }
    self.postMessage({ ok: true, result: runAbsent() })
  } catch (error) {
    self.postMessage({ ok: false, error: String(error) })
  }
}
