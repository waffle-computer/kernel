import { WasmImportModule } from "../../memory/wasm-format.js"
import { ErrorConstructor, wasmModuleImports } from "../../proc/intrinsics.js"
import type { MediaGuest, MediaSignalHooks } from "./guest.js"
import type { MediaConnection } from "./protocol.js"

interface PreparedMediaImage {
  readonly module: WebAssembly.Module
  readonly media?: MediaConnection
}

/** Whether `module` links the `runtime_media` WebCodecs transport. */
export function importsMedia(module: WebAssembly.Module): boolean {
  const entries = wasmModuleImports(module)
  for (let index = 0; index < entries.length; index++) {
    if (entries[index]!.module === WasmImportModule.RuntimeMedia) return true
  }
  return false
}

/**
 * Prepares the `runtime_media` imports for one guest image.
 * Returns `undefined` without loading `guest.ts` when the image neither has a media grant
 * nor imports `runtime_media`. When imported without a grant, binds `ABSENT_REGISTRY` (`-ENODEV`).
 */
export async function prepareMedia(
  { media: connection, module }: PreparedMediaImage,
  memory: () => WebAssembly.Memory | undefined,
  live: () => void,
  hooks?: MediaSignalHooks,
): Promise<MediaGuest | undefined> {
  if (!connection && !importsMedia(module)) return undefined
  const { createAbsentMediaGuest, createMediaGuest } = await import("./guest.js")
  live()
  const bound = () => {
    const value = memory()
    if (!value) throw new ErrorConstructor("Media memory is not bound")
    return value
  }
  if (!connection) return createAbsentMediaGuest(bound, live)
  return createMediaGuest(connection, bound, live, hooks)
}
