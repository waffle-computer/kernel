/**
 * The build of the kernel's core has to refuse a module with something of its own in memory. Each case plants something into a
 * copy of the crates and builds it: `bun packages/waffle/tests/kernel/core/refused.ts [CASE...]`. Set `CARGO_TARGET_DIR` to
 * share what every case compiles. `RUSTFLAGS_ADDED` tries another option of the compiler on all of them.
 */
import { appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { compile, KERNEL } from "../../../scripts/build-kernel.ts"
import { finishModule } from "../../../scripts/kernel-module.ts"
import { SCRATCH } from "../places.ts"

const [CALLS, LOCK] = ["core/src/calls.rs", "ground/src/lock.rs"]
interface Planted {
  /** Where it goes, at the end. The calls if this is left out. */
  readonly file?: string
  readonly rust: string
  readonly isRefused: boolean
}
const call = (body: string): string => `
#[unsafe(no_mangle)]
pub extern "C" fn planted(i: u32) -> u32 { ${body} }
`
const cases: Readonly<Record<string, Planted>> = {
  nothing: { rust: "", isRefused: false },
  "a static that begins as zeros": {
    rust: `static mut SEEN: [u32; 16] = [0; 16];${call("unsafe { let p = (&raw mut SEEN as *mut u32).add((i & 15) as usize); let n = p.read_volatile(); p.write_volatile(n + 1); n }")}`,
    isRefused: true,
  },
  "a table of numbers": {
    rust: `static TABLE: [u32; 16] = [3, 1, 4, 1, 5, 9, 2, 6, 5, 3, 5, 8, 9, 7, 9, 3];${call("TABLE[(i & 15) as usize]")}`,
    isRefused: true,
  },
  "a text": {
    rust: call(
      `let text = b"a text that is long enough to be data"; unsafe { (text.as_ptr()).add((i & 31) as usize).read_volatile() as u32 }`,
    ),
    isRefused: true,
  },
  "an array on a stack": {
    rust: call(
      "let words = Slot::at(i).row().after_wake(0); let mut a = [0u32; 64]; for k in 0..64 { a[k] = words.word(k as u32 * 4); } a[(i & 63) as usize]",
    ),
    isRefused: true,
  },
  // Outside of `ground` that is all there is of a lock, and it is over with the closure.
  "a proof of the lock that outlives it": {
    rust: call(
      "let kept = lock::with(WorkerId::at(i), |locked| Ok::<_, Refusal>(locked)); kept.is_ok() as u32",
    ),
    isRefused: true,
  },
  "a path that forgets the lock": {
    file: LOCK,
    rust: call(
      "let Some(held) = Held::take(WorkerId::at(i)) else { return 0 }; if head().undo().is(7) { return 1 } held.finish(); 2",
    ),
    isRefused: true,
  },
  "a lock that is given back on every path": {
    file: LOCK,
    rust: call(
      "let Some(held) = Held::take(WorkerId::at(i)) else { return 0 }; if head().undo().is(7) { held.give_up(); return 1 } held.finish(); 2",
    ),
    isRefused: false,
  },
  // Ordinary Rust that a compiler likes to turn into a table.
  "a match over numbers": {
    rust: call(
      "match i { 0 => 311, 1 => 17, 2 => 45, 3 => 1009, 4 => 52, 5 => 99, 6 => 23, 7 => 64, 8 => 5, 9 => 3111, _ => 0 }",
    ),
    isRefused: false,
  },
}

const repository = resolve(import.meta.dirname, "../../../../..")
const CRATES = "crates/kernel"
const scratch = mkdtempSync(join(SCRATCH, "waffle-refused-"))
process.on("exit", () => rmSync(scratch, { recursive: true }))
process.env.CARGO_TARGET_DIR ??= join(scratch, "target")
cpSync(join(repository, CRATES), join(scratch, CRATES), {
  recursive: true,
  filter: (path) => !path.startsWith(join(repository, CRATES, "target")),
})
cpSync(join(repository, "rust-toolchain.toml"), join(scratch, "rust-toolchain.toml"))
const added = process.env.RUSTFLAGS_ADDED
if (added) {
  const config = join(scratch, CRATES, ".cargo/config.toml")
  const flags = added.split(" ").map((flag) => `"${flag}"`)
  writeFileSync(
    config,
    readFileSync(config, "utf8").replace("rustflags = [", `rustflags = [${flags.join(", ")}, `),
  )
}
/** Cargo looks at the time of a file, so every case writes both anew. */
const originals = [CALLS, LOCK].map((name) => {
  const file = join(scratch, CRATES, name)
  return [file, readFileSync(file, "utf8")] as const
})

const asked = process.argv.slice(2)
let failed = 0
for (const [name, { file = CALLS, rust, isRefused }] of Object.entries(cases)) {
  if (asked.length > 0 && !asked.some((part) => name.includes(part))) continue
  for (const [path, original] of originals) writeFileSync(path, original)
  appendFileSync(join(scratch, CRATES, file), rust)
  let why: string | undefined
  let bytes = 0
  try {
    bytes = finishModule("kernel.wasm", compile(scratch, "core", []), KERNEL).length
  } catch (error) {
    why = (error as Error).message
  }
  const isRight = (why !== undefined) === isRefused
  if (!isRight) failed++
  console.log(`${isRight ? "ok" : "WRONG"}: ${name}: ${why ?? `accepted, ${bytes} bytes`}`)
}
process.exit(failed === 0 ? 0 : 1)
