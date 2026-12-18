import type { Wasi } from "../../core/wasi.js"
import { WasmImportModule } from "../../memory/wasm-format.js"
import { compileWat } from "./preview1-runtime.js"

type FdRead = (fd: number, iovs: number, count: number, nread: number) => number

const reader = new WebAssembly.Module(
  await compileWat(
    "fd-read-import.wat",
    `(module (import "wasi_snapshot_preview1" "fd_read"
      (func (param i32 i32 i32 i32) (result i32))))`,
  ),
)

/** `fd_read` as a guest of `wasi` imports it. */
export function importedFdRead(wasi: Wasi): FdRead {
  return wasi.imports(reader)[WasmImportModule.WasiPreview1]!.fd_read as FdRead
}
