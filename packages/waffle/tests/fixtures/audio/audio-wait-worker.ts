import { WasmImportModule } from "../../../memory/wasm-format.js"
import { createAudioGuest } from "../../../browser/audio/guest.js"
import {
  AUDIO_ERRNO,
  AudioOpenDescLayout,
  AudioOpenFlag,
  AudioOpenOutLayout,
  AudioStatusOutLayout,
  type AudioConnection,
  type AudioDirection,
} from "../../../browser/audio/protocol.js"

type SessionStep =
  | {
      readonly op: "open"
      readonly direction: AudioDirection
      readonly channels: number
      readonly sampleRate?: number
      readonly flags?: number
    }
  | { readonly op: "write"; readonly streamId: number; readonly frames: number }
  | { readonly op: "read"; readonly streamId: number; readonly frames: number }
  | { readonly op: "status"; readonly streamId: number }
  | { readonly op: "close"; readonly streamId: number }
  | { readonly op: "detach" }

type WorkerCommand =
  | {
      readonly kind: "wait"
      readonly connection: AudioConnection
      readonly streamId: number
      readonly minFrames: number
      readonly timeoutNs: bigint
      readonly flags: number
    }
  | {
      readonly kind: "session-init"
      readonly connection: AudioConnection
    }
  | {
      readonly kind: "session-step"
      readonly step: SessionStep
    }

interface AudioWorkerTable {
  open(descPtr: number, outPtr: number): number
  write(id: number, pcmPtr: number, frames: number): number
  read(id: number, pcmPtr: number, frames: number): number
  wait(id: number, minFrames: number, timeoutNs: bigint, flags: number): number
  status(id: number, outPtr: number): number
  close(id: number): number
}

declare const self: DedicatedWorkerGlobalScope

let sessionMemory: WebAssembly.Memory | undefined
let sessionGuest: ReturnType<typeof createAudioGuest> | undefined
let sessionApi: AudioWorkerTable | undefined

function runSessionStep(step: SessionStep): Record<string, unknown> {
  const memory = sessionMemory!
  const api = sessionApi!
  if (step.op === "open") {
    const desc = new DataView(memory.buffer, 0, AudioOpenDescLayout.BYTE_LENGTH)
    desc.setUint32(AudioOpenDescLayout.DIRECTION, step.direction, true)
    desc.setUint32(AudioOpenDescLayout.CHANNELS, step.channels, true)
    desc.setUint32(AudioOpenDescLayout.SAMPLE_RATE, step.sampleRate ?? 48_000, true)
    desc.setUint32(AudioOpenDescLayout.RING_FRAMES, 0, true)
    desc.setUint32(AudioOpenDescLayout.FLAGS, step.flags ?? AudioOpenFlag.NONE, true)
    const openErr = api.open(0, 64)
    if (openErr !== AUDIO_ERRNO.OK) {
      return { openErr, streamId: 0 }
    }
    const out = new DataView(memory.buffer, 64, AudioOpenOutLayout.BYTE_LENGTH)
    return { openErr, streamId: out.getUint32(AudioOpenOutLayout.STREAM_ID, true) }
  }
  if (step.op === "write") {
    return { written: api.write(step.streamId, 256, step.frames) }
  }
  if (step.op === "read") {
    return { read: api.read(step.streamId, 256, step.frames) }
  }
  if (step.op === "status") {
    const statusErr = api.status(step.streamId, 128)
    const view = new DataView(memory.buffer, 128, AudioStatusOutLayout.BYTE_LENGTH)
    return {
      statusErr,
      availableFrames: view.getUint32(AudioStatusOutLayout.AVAILABLE_FRAMES, true),
      freeFrames: view.getUint32(AudioStatusOutLayout.FREE_FRAMES, true),
      framesProcessed: view.getBigUint64(AudioStatusOutLayout.FRAMES_PROCESSED, true),
    }
  }
  if (step.op === "close") {
    return { closeErr: api.close(step.streamId) }
  }
  sessionGuest!.detach()
  return { detached: true }
}

self.onmessage = (event: MessageEvent<WorkerCommand>) => {
  const cmd = event.data
  if (cmd.kind === "wait") {
    const memory = new WebAssembly.Memory({ initial: 2 })
    const guest = createAudioGuest(
      cmd.connection,
      () => memory,
      () => {},
    )
    const api = guest.imports[WasmImportModule.RuntimeAudio] as unknown as AudioWorkerTable
    self.postMessage({ phase: "waiting" })
    const result = api.wait(cmd.streamId, cmd.minFrames, cmd.timeoutNs, cmd.flags)
    guest.detach()
    self.postMessage({ phase: "done", result, expectedIo: AUDIO_ERRNO.IO })
    return
  }
  if (cmd.kind === "session-init") {
    sessionMemory = new WebAssembly.Memory({ initial: 2 })
    sessionGuest = createAudioGuest(
      cmd.connection,
      () => sessionMemory!,
      () => {},
    )
    sessionApi = sessionGuest.imports[WasmImportModule.RuntimeAudio] as unknown as AudioWorkerTable
    self.postMessage({ phase: "ready" })
    return
  }
  self.postMessage({ phase: "step", result: runSessionStep(cmd.step) })
}
