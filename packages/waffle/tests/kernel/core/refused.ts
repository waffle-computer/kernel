/**
 * What the build of the kernel's core has to refuse: a module with something of its own in memory, and code that uses the lock or
 * the list of what to undo in a wrong way. Each case plants something into a copy of the crates and builds it:
 * `bun packages/waffle/tests/kernel/core/refused.ts [CASE...]`. Set `CARGO_TARGET_DIR` to share what every case compiles.
 * `RUSTFLAGS_ADDED` tries another option of the compiler on all of them.
 */
import { spawnSync } from "node:child_process"
import { appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { basename, join, resolve } from "node:path"
import { compile, KERNEL } from "../../../scripts/build-kernel.ts"
import { finishModule } from "../../../scripts/kernel-module.ts"
import { SCRATCH } from "../places.ts"

const [CALLS, LOCK] = ["core/src/calls.rs", "ground/src/lock.rs"]
interface Planted {
  /** Where it goes, at the end. The calls if this is left out. */
  readonly file?: string
  readonly rust: string
  /** What the compiler, the linker or the build says to it. Left out when it is right. */
  readonly refusal?: RegExp
}
/** The linker leaves no room for data, and the build looks for a stack. */
const HAS_MEMORY = /initial memory too small/
const HAS_STACK = /functions that use a stack in memory/
const call = (body: string): string => `
#[unsafe(no_mangle)]
pub extern "C" fn planted(i: u32) -> u32 { ${body} }
`
/** Wrong uses of what a feature gets. All of it is safe code, so only the types can refuse it. */
const locked = (body: string): string =>
  call(
    `let mut outside = Outside::at_the_start(); ground::lock::with(&mut outside, WorkerId::at(i), |locked| { ${body} Ok::<_, Refusal>(()) }).is_ok() as u32`,
  )
const committed = (body: string): string =>
  call(
    `let mut outside = Outside::at_the_start(); ground::change::commit(&mut outside, WorkerId::at(i), |_| Ok(()), |change, ()| { ${body} }).is_ok() as u32`,
  )
const cases: Readonly<Record<string, Planted>> = {
  nothing: { rust: "" },
  "a static that begins as zeros": {
    rust: `static mut SEEN: [u32; 16] = [0; 16];${call("unsafe { let p = (&raw mut SEEN as *mut u32).add((i & 15) as usize); let n = p.read_volatile(); p.write_volatile(n + 1); n }")}`,
    refusal: HAS_MEMORY,
  },
  "a table of numbers": {
    rust: `static TABLE: [u32; 16] = [3, 1, 4, 1, 5, 9, 2, 6, 5, 3, 5, 8, 9, 7, 9, 3];${call("TABLE[(i & 15) as usize]")}`,
    refusal: HAS_MEMORY,
  },
  "a text": {
    rust: call(
      `let text = b"a text that is long enough to be data"; unsafe { (text.as_ptr()).add((i & 31) as usize).read_volatile() as u32 }`,
    ),
    refusal: HAS_MEMORY,
  },
  "an array on a stack": {
    rust: call(
      "let words = WorkerId::at(i).area().stage(); let mut a = [0u32; 64]; for k in 0..64 { a[k] = words.word(k as u32 * 4); } a[(i & 63) as usize]",
    ),
    refusal: HAS_STACK,
  },
  // Outside of `ground` that is all there is of a lock, and it is over with the closure.
  "a proof of the lock that outlives it": {
    rust: call(
      "let mut outside = Outside::at_the_start(); let kept = ground::lock::with(&mut outside, WorkerId::at(i), |locked| Ok::<_, Refusal>(locked)); kept.is_ok() as u32",
    ),
    refusal: /lifetime may not live long enough/,
  },
  "the right use of a lock": { rust: locked("locked.add(ground::tables::global::stopped(), 1);") },
  "a lock within the lock": {
    rust: locked(
      "let _ = ground::lock::with(&mut outside, WorkerId::at(i), |_| Ok::<_, Refusal>(()));",
    ),
    refusal: /E0499|E0524/,
  },
  "a call into JavaScript under the lock": {
    rust: locked("ground::host::now(&outside);"),
    refusal: /E0502/,
  },
  "a word of a row in use that no undo puts back": {
    rust: locked("locked.fill(Slot::at(i).row().home(), Slot::at(i));"),
    refusal: /E0277.*Unnoted/s,
  },
  "the right use of a commit": {
    rust: committed(
      "let word = change.note(ground::tables::global::stopped()); change.mark().put(word, 1);",
    ),
  },
  "a word that changes and is not written down": {
    rust: committed("change.mark().put(ground::tables::global::stopped(), 1);"),
    refusal: /E0308.*Noted/s,
  },
  "a word that is written down too late": {
    rust: committed(
      "let marked = change.mark(); let word = change.note(ground::tables::global::stopped()); marked.put(word, 1);",
    ),
    refusal: /E0499/,
  },
  "a commit that fails half way": {
    rust: committed("Err::<(), Refusal>(Refusal::Busy)"),
    refusal: /E0277.*Small/s,
  },
  "a path that forgets the lock": {
    file: LOCK,
    rust: call(
      "let Some(held) = Held::take(&mut Outside(()), WorkerId::at(i)) else { return 0 }; if head().undo().is(7) { return 1 } held.finish(); 2",
    ),
    refusal: /the lock is not given back/,
  },
  "a lock that is given back on every path": {
    file: LOCK,
    rust: call(
      "let Some(held) = Held::take(&mut Outside(()), WorkerId::at(i)) else { return 0 }; if head().undo().is(7) { held.give_up(); return 1 } held.finish(); 2",
    ),
  },
  // Ordinary Rust that a compiler likes to turn into a table.
  "a match over numbers": {
    rust: call(
      "match i { 0 => 311, 1 => 17, 2 => 45, 3 => 1009, 4 => 52, 5 => 99, 6 => 23, 7 => 64, 8 => 5, 9 => 3111, _ => 0 }",
    ),
  },
}

const repository = resolve(import.meta.dirname, "../../../../..")
const CRATES = "crates/kernel"
const scratch = mkdtempSync(join(SCRATCH, "waffle-refused-"))
process.on("exit", () => rmSync(scratch, { recursive: true }))
process.env.CARGO_TARGET_DIR ??= join(scratch, "target")
cpSync(join(repository, CRATES), join(scratch, CRATES), {
  recursive: true,
  filter: (path) => basename(path) !== "target",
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
const asked = process.argv.slice(2)
let failed = 0
for (const [name, { file = CALLS, rust, refusal }] of Object.entries(cases)) {
  if (asked.length > 0 && !asked.some((part) => name.includes(part))) continue
  for (const [path, original] of originals) writeFileSync(path, original)
  appendFileSync(join(scratch, CRATES, file), rust)
  const what = built()
  const isRefused = typeof what === "string"
  const isRight = isRefused ? (refusal?.test(what) ?? false) : refusal === undefined
  if (!isRight) failed++
  const said = isRefused ? shortly(what) : `accepted, ${what} bytes`
  console.log(`${isRight ? "ok" : "WRONG"}: ${name}: ${said}`)
}
process.exit(failed === 0 ? 0 : 1)
