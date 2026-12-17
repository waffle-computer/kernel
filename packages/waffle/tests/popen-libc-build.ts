import { readFileSync } from "node:fs"
import { join } from "node:path"
import type { WasiTarget } from "../../../tools/wasi-libc-install.ts"
import { compileInlineCProbe, LINUX_PARITY_TARGETS } from "./linux-parity-libc-build.ts"

/** The fixture runs popen, and the same module stands in for the shell popen starts. */
export const POPEN_FIXTURE = "libc-popen"
export const POPEN_PROGRAM = `/bin/${POPEN_FIXTURE}`
export const POPEN_SHELL = "/bin/sh"
export const POPEN_TARGETS: readonly WasiTarget[] = LINUX_PARITY_TARGETS

/** The fixture's stdout on Linux, with the system shell. */
export function expectedPopenOutput(): string {
  return readFileSync(join(import.meta.dir, `fixtures/${POPEN_FIXTURE}.expected`), "utf8")
}

export function compilePopenFixture(target: WasiTarget): Promise<Uint8Array<ArrayBuffer>> {
  const source = readFileSync(join(import.meta.dir, `fixtures/${POPEN_FIXTURE}.c`), "utf8")
  return compileInlineCProbe(POPEN_FIXTURE, source, target)
}
