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

// Track the kernel's own refusals without changing the CompileError callers receive.
const retiredImports = new WeakSet<WebAssembly.CompileError>()
export const isRetiredImport = (error: unknown): boolean =>
  error instanceof WebAssembly.CompileError && retiredImports.has(error)

/** Throws for a retired call. Every refusal gets its text from here. */
export function checkImport(module: string, name: string): void {
  if (module !== WasmImportModule.RuntimeProc || !RETIRED.has(name)) return
  const error = new WebAssembly.CompileError(`unsupported import ${module}.${name}`)
  retiredImports.add(error)
  throw error
}

/** The function imports in the program's own order, shared by both ends of a lane. */
export function wantedBy(program: WebAssembly.Module): GuestImport[] {
  const wanted: GuestImport[] = []
  for (const { module, name, kind } of WebAssembly.Module.imports(program)) {
    if (kind !== "function") continue
    checkImport(module, name)
    wanted.push({ module, name })
  }
  return wanted
}
