import { createAudioGuest } from "../../../browser/audio/guest.js"
import {
  AUDIO_ERRNO,
  RUNTIME_AUDIO_MODULE,
  type AudioConnection,
} from "../../../browser/audio/protocol.js"

interface WaitRequest {
  readonly connection: AudioConnection
  readonly streamId: number
  readonly minFrames: number
  readonly timeoutNs: bigint
  readonly flags: number
}

interface AudioWaitTable {
  wait(id: number, minFrames: number, timeoutNs: bigint, flags: number): number
}

declare const self: DedicatedWorkerGlobalScope

self.onmessage = (event: MessageEvent<WaitRequest>) => {
  const { connection, streamId, minFrames, timeoutNs, flags } = event.data
  const memory = new WebAssembly.Memory({ initial: 1 })
  const guest = createAudioGuest(
    connection,
    () => memory,
    () => {},
  )
  const api = guest.imports[RUNTIME_AUDIO_MODULE] as unknown as AudioWaitTable
  self.postMessage({ phase: "waiting" })
  const result = api.wait(streamId, minFrames, timeoutNs, flags)
  guest.detach()
  self.postMessage({ phase: "done", result, expectedIo: AUDIO_ERRNO.IO })
}
