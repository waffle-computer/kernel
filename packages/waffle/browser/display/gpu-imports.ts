import { WasmImportModule } from "../../memory/wasm-format.js"

/** Whether `module` links the WebGPU transport. */
export function importsGpu(module: WebAssembly.Module): boolean {
  return WebAssembly.Module.imports(module).some(
    (entry) => entry.module === WasmImportModule.RuntimeGpu,
  )
}
