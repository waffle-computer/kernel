import { ExecutableFormatError } from "../../proc/start-failure.js"
import {
  createAbsentAudioGuest,
  createAudioGuest,
  type AudioGuest,
  type AudioGuestSignals,
} from "./guest.js"
import type { AudioConnection } from "./protocol.js"

/** Loaded only for an image that imports this service or has a grant. */
export function prepareAudio(
  connection: AudioConnection | undefined,
  memory: () => WebAssembly.Memory | undefined,
  live: () => void,
  signals?: AudioGuestSignals,
): AudioGuest {
  live()
  const bound = (): WebAssembly.Memory => {
    const value = memory()
    if (!value) throw new ExecutableFormatError("Audio memory is not bound")
    return value
  }
  if (!connection) return createAbsentAudioGuest(bound, live)
  return createAudioGuest(connection, bound, live, signals)
}
