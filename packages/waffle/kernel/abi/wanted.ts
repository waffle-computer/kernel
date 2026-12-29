import { WasmImportModule } from "../../memory/wasm-format.ts"
import type { GuestImport } from "./imports.ts"

// Prepared modules skip source admission. Refuse obsolete calls before either end of a lane
// numbers the imports or the Worker supplies a stub for an unimplemented call.
const RETIRED = new Set([
  "exec_access",
  "inherited_fd",
  "interrupted",
  "job_of",
  "kill_job",
  "wait_job",
  "pipe",
  "poll",
])

export const allowedImport = (module: string, name: string): boolean =>
  module !== WasmImportModule.RuntimeProc || !RETIRED.has(name)

/** The function imports in the program's own order, shared by both ends of a lane. */
export function wantedBy(program: WebAssembly.Module): GuestImport[] {
  const wanted: GuestImport[] = []
  for (const { module, name, kind } of WebAssembly.Module.imports(program)) {
    if (kind !== "function") continue
    if (!allowedImport(module, name))
      throw new WebAssembly.CompileError(`unsupported import ${module}.${name}`)
    wanted.push({ module, name })
  }
  return wanted
}
