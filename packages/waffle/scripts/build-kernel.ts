/**
 * Builds the kernel's core from `crates/kernel` and looks at what came out. Only tests use it so far.
 *
 * bun scripts/build-kernel.ts DIRECTORY
 *
 * `plain` is the module for a page. In `checked` it calls JavaScript before every access that changes memory, and in `loads`
 * before every load too, see `crates/kernel/pauses`.
 */
import { execFileSync } from "node:child_process"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { BridgeSection, CORE_FILE } from "../kernel/core/core.ts"
import { type Allowed, finishModule, withSection } from "./kernel-module.ts"

const TARGET = "wasm32-unknown-unknown"
const CRATES = "crates/kernel"
/** What ends up beside the crates when somebody builds there. */
const MADE = "target"
/** A tool for the tests' modules. It runs on this computer, and nothing of it is in what ships. */
const PAUSES = "pauses"

export const KERNEL: Allowed = {
  imports: [
    "kernel.memory",
    "at.*",
    "host.now",
    "host.moment",
    "host.woken",
    "host.ring",
    "host.notes",
    "host.spend",
    "host.ask",
    "host.measure",
  ],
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
/** They end up in `CORE_FILE`, each in a section of its own. */
const BRIDGES: readonly {
  readonly section: BridgeSection
  readonly features: readonly string[]
}[] = [
  { section: BridgeSection.OWN, features: [] },
  { section: BridgeSection.SHARED, features: ["shared"] },
]
const MODULES: readonly Module[] = [
  { name: CORE_FILE, crate: "core", features: [], allowed: KERNEL },
  // Never in a page: a second module on the same tables.
  { name: "checks.wasm", crate: "checks", features: [], allowed: KERNEL },
]
/** The builds with pauses, and what each asks of the tool. */
const PAUSED = { checked: [], loads: ["loads"] } as const
/** What the library of a crate is called. */
const LIBRARIES: Readonly<Record<string, string>> = {
  core: "kernel",
  bridge: "bridge",
  checks: "checks",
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
/** The numbers that both languages share come from TypeScript. */
function writeTables(root: string): void {
  execFileSync(process.execPath, [join(root, "tooling/kernel-tables.ts")], { stdio: "inherit" })
}

/** Makes the three builds in `out`. */
function buildKernel(root: string, out: string): void {
  const repository = resolve(root, "../..")
  writeTables(root)
  const save = (build: string, name: string, bytes: Uint8Array): void => {
    mkdirSync(join(out, build), { recursive: true })
    writeFileSync(join(out, build, name), bytes)
  }
  for (const { name, crate, features, allowed } of MODULES)
    save("plain", name, finishModule(name, compile(repository, crate, features), allowed))
  /** Compiles both, and puts them into the core of these builds. */
  const addBridges = (
    builds: readonly string[],
    more: readonly string[],
    allowed: Allowed,
  ): void => {
    const made = BRIDGES.map(({ section, features }) => {
      const bytes = compile(repository, "bridge", more.concat(features))
      return { section, bytes: finishModule(section, bytes, allowed) }
    })
    for (const build of builds) {
      const core = readFileSync(join(out, build, CORE_FILE))
      const add = (whole: Uint8Array, { section, bytes }: (typeof made)[number]): Uint8Array =>
        withSection(whole, section, bytes)
      save(build, CORE_FILE, made.reduce(add, core))
    }
  }
  addBridges(["plain"], [], BRIDGE)
  const tool = join(repository, CRATES, PAUSES)
  // From the root, because the settings beside the crates would make a module of it.
  execFileSync(
    "cargo",
    ["build", "--release", "--locked", "--manifest-path", join(tool, "Cargo.toml")],
    { cwd: repository, stdio: "inherit" },
  )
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
      join(process.env.CARGO_TARGET_DIR ?? join(tool, MADE), "release/waffle-kernel-pauses"),
      made.concat(options),
      { stdio: "inherit" },
    )
  }
  for (const [build, options] of Object.entries(PAUSED)) {
    mkdirSync(join(out, build), { recursive: true })
    pause(core, build, "kernel", options)
    pause(checks, build, "checks", options)
  }
  addBridges(Object.keys(PAUSED), ["checked"], COUNTING)
}

if (import.meta.main) {
  const [out] = process.argv.slice(2)
  if (!out) throw new Error("bun scripts/build-kernel.ts DIRECTORY")
  buildKernel(resolve(import.meta.dir, ".."), resolve(out))
}
