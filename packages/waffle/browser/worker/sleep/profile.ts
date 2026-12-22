import {
  PREPARE_SLEEP_EXPORT,
  WasmImportModule,
  WasmJsKind,
  WasmSleepImport,
} from "../../../memory/wasm-format.js"
import { wasmModuleExports, wasmModuleImports } from "../../../proc/intrinsics/host.js"

const BOUNDED_IDLE_MS = 2_000
const DESKTOP_IDLE_MS = 15_000

export function defaultIdleTimeoutMs(bounded: boolean): number {
  return bounded ? BOUNDED_IDLE_MS : DESKTOP_IDLE_MS
}

/** The linker may discard either unused wait hook. With neither, no wait can ever advertise. */
export function hasSleepHooks(module: WebAssembly.Module): boolean {
  const entries = wasmModuleImports(module)
  let reserve = false
  let resume = false
  let wait = false
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!
    if (entry.module !== WasmImportModule.RuntimeProc || entry.kind !== WasmJsKind.Function)
      continue
    if (entry.name === WasmSleepImport.READ || entry.name === WasmSleepImport.PPOLL) wait = true
    if (entry.name === WasmSleepImport.RESERVE) reserve = true
    if (entry.name === WasmSleepImport.RESUME) resume = true
  }
  if (!wait || !reserve || !resume) return false
  const exports = wasmModuleExports(module)
  for (let i = 0; i < exports.length; i++) {
    const entry = exports[i]!
    if (entry.name === PREPARE_SLEEP_EXPORT && entry.kind === WasmJsKind.Function) return true
  }
  return false
}
