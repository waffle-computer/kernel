import { WASI_THREADS_TARGET, wasiTarget } from "../../../../tools/program-build-tools.ts"
import type { WasiTarget } from "../../../../tools/wasi-libc-install.ts"

export const targets = [wasiTarget, WASI_THREADS_TARGET]
export const Program = {
  Features: "features.wasm",
  Mixed: "mixed.wasm",
  Lto: "lto.wasm",
  Legacy: "legacy.wasm",
  Threads: "threads.wasm",
  NoExceptions: "noeh.wasm",
  Parse: "parse.wasm",
} as const

export function exceptionFixtures(target: WasiTarget) {
  const common: string[] = [Program.Features, Program.Mixed, Program.Lto, Program.Legacy]
  if (target === WASI_THREADS_TARGET) common.push(Program.Threads)
  return common
}
