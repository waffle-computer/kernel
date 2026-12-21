import { createAudioGuest } from "../../../browser/audio/guest.js"
import {
  AUDIO_ERRNO,
  AudioDirection,
  AudioOpenDescLayout,
  AudioOpenFlag,
  AudioOpenOutLayout,
  RUNTIME_AUDIO_MODULE,
  type AudioConnection,
} from "../../../browser/audio/protocol.js"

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
      readonly kind: "open-write"
      readonly connection: AudioConnection
      readonly channels: number
      readonly frames: number
    }
  | {
      readonly kind: "close-only"
      readonly connection: AudioConnection
      readonly streamId: number
    }

interface AudioWorkerTable {
  open(descPtr: number, outPtr: number): number
  write(id: number, pcmPtr: number, frames: number): number
  wait(id: number, minFrames: number, timeoutNs: bigint, flags: number): number
  close(id: number): number
}

declare const self: DedicatedWorkerGlobalScope

self.onmessage = (event: MessageEvent<WorkerCommand>) => {
  const cmd = event.data
  const memory = new WebAssembly.Memory({ initial: 2 })
  const guest = createAudioGuest(
    cmd.connection,
    () => memory,
    () => {},
  )
  const api = guest.imports[RUNTIME_AUDIO_MODULE] as unknown as AudioWorkerTable
  if (cmd.kind === "wait") {
    self.postMessage({ phase: "waiting" })
    const result = api.wait(cmd.streamId, cmd.minFrames, cmd.timeoutNs, cmd.flags)
    guest.detach()
    self.postMessage({ phase: "done", result, expectedIo: AUDIO_ERRNO.IO })
    return
  }
  if (cmd.kind === "open-write") {
    const desc = new DataView(memory.buffer, 0, AudioOpenDescLayout.BYTE_LENGTH)
    desc.setUint32(AudioOpenDescLayout.DIRECTION, AudioDirection.PLAYBACK, true)
    desc.setUint32(AudioOpenDescLayout.CHANNELS, cmd.channels, true)
    desc.setUint32(AudioOpenDescLayout.SAMPLE_RATE, 48_000, true)
    desc.setUint32(AudioOpenDescLayout.RING_FRAMES, 0, true)
    desc.setUint32(AudioOpenDescLayout.FLAGS, AudioOpenFlag.NONE, true)
    const openErr = api.open(0, 64)
    if (openErr !== AUDIO_ERRNO.OK) {
      guest.detach()
      self.postMessage({ phase: "done", openErr, streamId: 0, written: 0 })
      return
    }
    const out = new DataView(memory.buffer, 64, AudioOpenOutLayout.BYTE_LENGTH)
    const streamId = out.getUint32(AudioOpenOutLayout.STREAM_ID, true)
    const written = api.write(streamId, 256, cmd.frames)
    guest.detach()
    self.postMessage({ phase: "done", openErr, streamId, written })
    return
  }
  const closeErr = api.close(cmd.streamId)
  guest.detach()
  self.postMessage({ phase: "done", closeErr })
}
