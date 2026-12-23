/**
 * Builds the kernel's core from `crates/kernel`, looks at what came out, and leaves it in `kernel/core/modules`. A build whose
 * input has not changed is kept. Without a Rust toolchain that is all that works.
 *
 * node scripts/build-kernel.ts [--verify | --cache-key]
 * node scripts/build-kernel.ts --tests DIRECTORY    the modules for tests, with a pause at every step, see `lab/core-rust/pauses`
 */
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { KERNEL_ASSETS, kernelChecksums, verifyKernel } from "../tooling/kernel-assets.ts"
import { type Allowed, finishModule } from "./kernel-module.ts"

const TARGET = "wasm32-unknown-unknown"
const CRATES = "crates/kernel"
/** What ends up beside the crates when somebody builds there. */
const MADE = "target"

export const KERNEL: Allowed = {
  imports: ["kernel.memory", "at.*", "host.now", "host.woken", "host.notes"],
  variables: [],
}
const BRIDGE: Allowed = {
  imports: ["program.memory", "kernel.*", "host.*", "stage.*", "slow.*", "turns.budget"],
  variables: ["current", "known", "masks"],
}
const COUNTING: Allowed = { ...BRIDGE, imports: BRIDGE.imports.concat("test.tell") }

interface Module {
  readonly name: string
  readonly crate: string
  readonly features: readonly string[]
  readonly allowed: Allowed
}
const MODULES: readonly Module[] = [
  { name: "kernel.wasm", crate: "core", features: [], allowed: KERNEL },
  { name: "bridge.wasm", crate: "bridge", features: [], allowed: BRIDGE },
  { name: "bridge-shared.wasm", crate: "bridge", features: ["shared"], allowed: BRIDGE },
]
/** What the library of a crate is called. */
const LIBRARIES: Readonly<Record<string, string>> = {
  core: "kernel",
  bridge: "bridge",
  checks: "checks",
}

function inputHash(repository: string): string {
  const crates = readdirSync(join(repository, CRATES), { recursive: true, encoding: "utf8" })
    .filter((file) => !file.startsWith(MADE) && /\.(rs|toml|lock)$/.test(file))
    .map((file) => `${CRATES}/${file}`)
  const inputs = crates
    .concat(
      "rust-toolchain.toml",
      "packages/waffle/memory/wasm-format.ts",
      "packages/waffle/scripts/build-kernel.ts",
      "packages/waffle/scripts/kernel-module.ts",
      "packages/waffle/tooling/kernel-assets.ts",
    )
    .toSorted()
  const hash = createHash("sha256")
  // Names and digests are framed, so moving bytes between neighbours changes the key.
  for (const file of inputs) {
    const content = createHash("sha256")
      .update(readFileSync(join(repository, file)))
      .digest()
    hash.update(file).update("\0").update(content)
  }
  return hash.digest("hex")
}

/** All builds of one crate go to one place, so each module is read before the next is made. */
export function compile(
  repository: string,
  crate: string,
  features: readonly string[],
): Uint8Array {
  const cwd = join(repository, CRATES)
  const output = resolve(cwd, process.env.CARGO_TARGET_DIR ?? MADE)
  const args = [
    "build",
    "--locked",
    "--release",
    "-p",
    `waffle-kernel-${crate}`,
    "--target-dir",
    output,
  ]
  try {
    execFileSync("cargo", args.concat(features.flatMap((feature) => ["--features", feature])), {
      cwd,
      stdio: "inherit",
    })
  } catch (cause) {
    throw new Error(
      `The kernel's core was not built. When the linker says that the initial memory is too small, the module has data of its own: a static, a text, or an array that is looked up. Without a Rust toolchain, install the pinned one and run rustup target add ${TARGET}.`,
      { cause },
    )
  }
  return readFileSync(join(output, TARGET, "release", `${LIBRARIES[crate]}.wasm`))
}
/** The numbers that both languages share come from TypeScript, and that needs Bun. */
function writeTables(root: string): void {
  execFileSync("bun", [join(root, "tooling/kernel-tables.ts")], { stdio: "inherit" })
}

export function buildKernel(root: string, prebuilt: boolean): void {
  const repository = resolve(root, "../..")
  const directory = join(root, KERNEL_ASSETS.directory)
  const stamp = join(directory, KERNEL_ASSETS.inputHash)
  try {
    if (readFileSync(stamp, "utf8") !== inputHash(repository))
      throw new Error("the kernel's core was built from other source")
    return verifyKernel(root)
  } catch (error) {
    if (prebuilt) throw error
  }
  writeTables(root)
  mkdirSync(directory, { recursive: true })
  for (const { name, crate, features, allowed } of MODULES)
    writeFileSync(
      join(directory, name),
      finishModule(name, compile(repository, crate, features), allowed),
    )
  writeFileSync(join(directory, KERNEL_ASSETS.checksums), kernelChecksums(root))
  writeFileSync(stamp, inputHash(repository))
}

/** The build that a page gets, and the two with a pause: before every access that changes memory, and before every load too. */
const PAUSED = { checked: [], loads: ["loads"] } as const
const PAUSES = "lab/core-rust/pauses"
function buildForTests(root: string, out: string): void {
  const repository = resolve(root, "../..")
  buildKernel(root, false)
  const save = (build: string, name: string, bytes: Uint8Array): void => {
    mkdirSync(join(out, build), { recursive: true })
    writeFileSync(join(out, build, name), bytes)
  }
  for (const name of KERNEL_ASSETS.modules)
    save("plain", name, readFileSync(join(root, KERNEL_ASSETS.directory, name)))
  save(
    "plain",
    "checks.wasm",
    finishModule("checks.wasm", compile(repository, "checks", []), KERNEL),
  )
  const tool = join(repository, PAUSES)
  execFileSync("cargo", ["build", "--release", "--locked"], { cwd: tool, stdio: "inherit" })
  /** With names, so that a pause can say where it is. */
  const named = (crate: string): string => {
    const file = join(out, `named-${crate}.wasm`)
    writeFileSync(file, compile(repository, crate, []))
    return file
  }
  const [core, checks] = [named("core"), named("checks")]
  const pause = (input: string, build: string, name: string, options: readonly string[]): void => {
    const made = [input, join(out, build, `${name}.wasm`), join(out, build, `${name}-sites.json`)]
    execFileSync(
      join(process.env.CARGO_TARGET_DIR ?? join(tool, MADE), "release/waffle-lab-pauses"),
      made.concat(options),
      { stdio: "inherit" },
    )
  }
  const counting = [
    ["bridge.wasm", ["checked"]],
    ["bridge-shared.wasm", ["checked", "shared"]],
  ] as const
  const bridges = counting.map(
    ([name, features]) =>
      [name, finishModule(name, compile(repository, "bridge", features), COUNTING)] as const,
  )
  for (const [build, options] of Object.entries(PAUSED)) {
    for (const [name, bytes] of bridges) save(build, name, bytes)
    pause(core, build, "kernel", options)
    pause(checks, build, "checks", options)
  }
}

// CI uses the runner's Node before tool setup. A warm cache needs neither Bun nor Rust.
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const root = resolve(import.meta.dirname, "..")
  const tests = process.argv.indexOf("--tests")
  if (process.argv.includes("--cache-key"))
    console.log(`key=kernel-core-v1-${inputHash(resolve(root, "../.."))}`)
  else if (tests > 0) buildForTests(root, resolve(process.argv[tests + 1]!))
  else
    buildKernel(
      root,
      process.argv.includes("--verify") || process.env.WAFFLE_KERNEL_PREBUILT === "1",
    )
}
