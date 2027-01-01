/**
 * Takes the mark of `reserved-pages.ts` away from each place that sets it, and lets a cut lose it too early. Each time it builds the core,
 * and the case for that place has to fail: `bun packages/waffle/tests/kernel/core/reserved-faults.ts [FAULT...]`. Set
 * `CARGO_TARGET_DIR` to share what it compiles.
 */
import { spawnSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { buildForPage } from "../../../scripts/build-kernel.ts"
import { Core, FOLDER_FOR_PAGES } from "./builds.ts"
import { copyCrates, CRATES } from "./planted.ts"

interface Fault {
  readonly file: string
  readonly right: string
  readonly wrong: string
  /** The case that has to notice it. */
  readonly noticed: string
}
const SET = "note_reserved(edit, row);"
const faults: Readonly<Record<string, Fault>> = {
  "an allocation sets no mark": {
    file: "core/src/memory_files/allocate.rs",
    right: SET,
    wrong: "",
    noticed: "an allocation leaves pages behind the end",
  },
  "a growth sets no mark": {
    file: "core/src/mappings/backing.rs",
    right: SET,
    wrong: "",
    noticed: "a growth of a mapped file leaves pages behind the end",
  },
  "a loaded file gets no mark": {
    file: "core/src/disk/names.rs",
    right: "mode.with(mode_flag::RESERVED)",
    wrong: "mode",
    noticed: "a file with pages behind its end comes back from the disk",
  },
  "a part of a cut takes the mark away": {
    file: "core/src/pages.rs",
    right: "if may_have_more && left <= keep {",
    wrong: "if may_have_more {",
    noticed: "a cut in parts",
  },
}
const SCRIPT = join(import.meta.dir, "reserved-pages.ts")
const scratch = copyCrates("waffle-reserved-")
const modules = join(scratch, "modules")

/** What the cases say about the core in the copy. */
function said(): string {
  buildForPage(scratch, join(modules, FOLDER_FOR_PAGES))
  const env = { ...process.env, LAB_CORE: Core.RUST, PLANTED_MODULES: modules }
  const { stdout, stderr } = spawnSync(process.execPath, [SCRIPT], { env, encoding: "utf8" })
  return stdout + stderr
}
function saidWith({ file, right, wrong }: Fault): string {
  const path = join(scratch, CRATES, file)
  const original = readFileSync(path, "utf8")
  if (original.split(right).length !== 2) throw new Error(`${file} has another "${right}" now`)
  writeFileSync(path, original.replace(right, wrong))
  try {
    return said()
  } finally {
    writeFileSync(path, original)
  }
}
const asked = process.argv.slice(2)
const isAsked = (name: string): boolean =>
  asked.length === 0 || asked.some((part) => name.includes(part))
let failed = 0
function tell(name: string, isRight: boolean, lines: string): void {
  if (!isRight) failed++
  console.log(isRight ? `ok: ${name}` : `WRONG: ${name}\n${lines}`)
}
const whole = said()
tell("without a fault", !whole.includes("WRONG") && whole.includes("ok: "), whole)
for (const [name, fault] of Object.entries(faults).filter(([name]) => isAsked(name))) {
  const lines = saidWith(fault)
  tell(name, lines.includes(`WRONG: ${fault.noticed}`), lines)
}
process.exit(failed === 0 ? 0 : 1)
