/**
 * Faults in the kernel's crates, each of which a case of a script has to notice. It builds the core in a copy, without a fault and then
 * with each, and the script takes that core with `coreToTest`. Set `CARGO_TARGET_DIR` to share what it compiles.
 */
import { spawnSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { KERNEL_BUILD } from "../../../kernel/core/kernel-build.ts"
import { buildForPage } from "../../../scripts/build-kernel.ts"
import { Core, FOLDER_FOR_PAGES } from "./builds.ts"
import { copyCrates, CRATES } from "./planted.ts"

export interface Fault {
  readonly file: string
  readonly right: string
  readonly wrong: string
  /** The case that has to notice it. */
  readonly noticed: string
}
/** What the script says about the core in the copy. */
function saidBy(script: string, scratch: string): string {
  const modules = join(scratch, "modules")
  buildForPage(scratch, join(modules, FOLDER_FOR_PAGES), KERNEL_BUILD)
  const env = { ...process.env, LAB_CORE: Core.RUST, PLANTED_MODULES: modules }
  const { stdout, stderr } = spawnSync(process.execPath, [script], { env, encoding: "utf8" })
  return stdout + stderr
}
function saidWith({ file, right, wrong }: Fault, script: string, scratch: string): string {
  const path = join(scratch, CRATES, file)
  const original = readFileSync(path, "utf8")
  if (original.split(right).length !== 2) throw new Error(`${file} has another "${right}" now`)
  writeFileSync(path, original.replace(right, wrong))
  try {
    return saidBy(script, scratch)
  } finally {
    writeFileSync(path, original)
  }
}
/** Tries the faults whose name has one of the words on the command line, or all, and ends the process. */
export function tryFaults(script: string, faults: Readonly<Record<string, Fault>>): never {
  const scratch = copyCrates("waffle-fault-")
  const asked = process.argv.slice(2)
  const isAsked = (name: string): boolean =>
    asked.length === 0 || asked.some((part) => name.includes(part))
  let failed = 0
  const tell = (name: string, isRight: boolean, lines: string): void => {
    if (!isRight) failed++
    console.log(isRight ? `ok: ${name}` : `WRONG: ${name}\n${lines}`)
  }
  const whole = saidBy(script, scratch)
  tell("without a fault", !whole.includes("WRONG") && whole.includes("ok: "), whole)
  for (const [name, fault] of Object.entries(faults).filter(([name]) => isAsked(name))) {
    const lines = saidWith(fault, script, scratch)
    tell(name, lines.includes(`WRONG: ${fault.noticed}`), lines)
  }
  process.exit(failed === 0 ? 0 : 1)
}
