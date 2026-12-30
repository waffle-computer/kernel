/**
 * What the build of the kernel's core has to refuse: a module with something of its own in memory, and code that uses the lock or
 * the list of what to undo in a wrong way. Each case plants something into a copy of the crates and builds it:
 * `bun packages/waffle/tests/kernel/core/refused.ts [CASE...]`. Set `CARGO_TARGET_DIR` to share what every case compiles.
 * `RUSTFLAGS_ADDED` tries another option of the compiler on all of them.
 */
import { spawnSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { compile, KERNEL } from "../../../scripts/build-kernel.ts"
import { finishModule } from "../../../scripts/kernel-module.ts"
import { copyCrates, CRATES } from "./planted.ts"
import { PART, refusals } from "./refusal-cases.ts"

const asked = process.argv.slice(2)
const cases = refusals(asked)
if (cases.length === 0) throw new Error(`No refusal case matches ${asked.join(" ")}`)
const scratch = copyCrates("waffle-refused-")
// Concurrent parts must never read another part's kernel.wasm, even with a shared target directory in the environment.
if (asked[0] === PART) process.env.CARGO_TARGET_DIR = join(scratch, "target")
const added = process.env.RUSTFLAGS_ADDED
if (added) {
  const config = join(scratch, CRATES, ".cargo/config.toml")
  const flags = added.split(" ").map((flag) => `"${flag}"`)
  writeFileSync(
    config,
    readFileSync(config, "utf8").replace("rustflags = [", `rustflags = [${flags.join(", ")}, `),
  )
}
/** What came of the build: how large the module is, or why there is none. */
function built(): number | string {
  const cwd = join(scratch, CRATES)
  const args = "build --locked --release --color never -p waffle-kernel-core --target-dir"
  // `compile` leaves the words of the compiler to whoever reads the terminal, so this asks for them first.
  const { status, stderr } = spawnSync(
    "cargo",
    args.split(" ").concat(resolve(cwd, process.env.CARGO_TARGET_DIR!)),
    { cwd, encoding: "utf8" },
  )
  if (status !== 0) return stderr
  try {
    return finishModule("kernel.wasm", compile(scratch, "core", []), KERNEL).length
  } catch (error) {
    return (error as Error).message
  }
}
/** The lines that say what is wrong. */
const shortly = (why: string): string =>
  why.match(/^(error|\s*= note: rust-lld: error).*$/gm)?.join("; ") ?? why
let failed = 0
for (const { name, file, rust, refusal } of cases) {
  // Only touching the file under test lets Cargo reuse the ground crate for every case in calls.rs.
  const path = join(scratch, CRATES, file)
  const original = readFileSync(path, "utf8")
  writeFileSync(path, original + rust)
  const what = built()
  writeFileSync(path, original)
  const isRefused = typeof what === "string"
  const isRight = isRefused ? (refusal?.test(what) ?? false) : refusal === undefined
  if (!isRight) failed++
  const said = isRefused ? shortly(what) : `accepted, ${what} bytes`
  console.log(`${isRight ? "ok" : "WRONG"}: ${name}: ${said}`)
}
process.exit(failed === 0 ? 0 : 1)
