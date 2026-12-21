import { WasmImportModule } from "../../memory/wasm-format.js"
import { ExecutableFormatError } from "../../proc/start-failure.js"
import { wasmModuleImports } from "../../proc/intrinsics.js"
import type { AudioGuest, AudioGuestSignals } from "./guest.js"
import type { AudioConnection } from "./protocol.js"

export interface PreparedAudioImage {
  readonly module: WebAssembly.Module
  readonly audio?: AudioConnection
  readonly signals?: AudioGuestSignals
}

/** Whether `module` imports any function from `runtime_audio`. */
export function importsAudio(module: WebAssembly.Module): boolean {
  const imports = wasmModuleImports(module)
  for (let idx = 0; idx < imports.length; idx++) {
    if (imports[idx]!.module === WasmImportModule.RuntimeAudio) return true
  }
  return false
}

/**
 * Lazily prepare `runtime_audio` imports for a guest image.
 * Returns `undefined` when neither a grant nor a `runtime_audio` import is present,
 * avoiding loading `guest.ts` or `ring.ts` on non-audio processes.
 */
export async function prepareAudio(
  { audio: connection, module, signals }: PreparedAudioImage,
  memory: () => WebAssembly.Memory | undefined,
  live: () => void,
): Promise<AudioGuest | undefined> {
  if (!connection && !importsAudio(module)) return undefined
  const { createAbsentAudioGuest, createAudioGuest } = await import("./guest.js")
  live()
  const bound = (): WebAssembly.Memory => {
    const value = memory()
    if (!value) throw new ExecutableFormatError("Audio memory is not bound")
    return value
  }
  if (!connection) return createAbsentAudioGuest(bound, live)
  return createAudioGuest(connection, bound, live, signals)
}
