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
import { BRIDGE_SECTION } from "../kernel/core/core.ts"
import { CORE_FILE, LANES_FILE } from "../kernel/core/source.ts"
import {
  type Allowed,
  finishModule,
  withMemoryPlace,
  withNet,
  withSection,
} from "./kernel-module.ts"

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
    "host.of_wall",
    "host.woken",
    "host.ring",
    "host.notes",
    "host.spend",
    "host.ask",
    "host.ask_contents",
    "host.program_of",
    "host.show",
    "host.pour",
    "host.asked_over",
    "host.measure",
  ],
  variables: [],
}
const BRIDGE: Allowed = {
  imports: ["program.memory", "kernel.*", "host.*", "stage.*", "slow.*"].concat(
    "turns.budget",
    "turns.broken",
  ),
  variables: ["current", "known", "masks"],
}
const COUNTING: Allowed = { ...BRIDGE, imports: BRIDGE.imports.concat("test.tell") }
/** The build of the same crate for programs behind lanes. */
const FOR_LANES = ["lane"]
const LANES: Allowed = {
  imports: ["program.memory", "kernel.*", "host.*", "stage.*", "slow.*", "room.start"],
  variables: ["apart", "current"],
}

interface Module {
  readonly name: string
  readonly crate: string
  readonly features: readonly string[]
  readonly allowed: Allowed
}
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
/** Builds the tool that puts pauses into a module, and answers where it is. */
export function buildPauses(repository: string): string {
  const tool = join(repository, CRATES, PAUSES)
  // From the root, because the settings beside the crates would make a module of it.
  execFileSync(
    "cargo",
    ["build", "--release", "--locked", "--manifest-path", join(tool, "Cargo.toml")],
    { cwd: repository, stdio: "inherit" },
  )
  return join(process.env.CARGO_TARGET_DIR ?? join(tool, MADE), "release/waffle-kernel-pauses")
}
/** Puts the pauses into `input`. Answers the module and the list of its sites. */
function pause(
  tool: string,
  input: string,
  out: string,
  options: readonly string[],
): readonly [module: string, sites: string] {
  const made = [`${out}.wasm`, `${out}-sites.json`] as const
  execFileSync(tool, [input].concat(made, options), { stdio: "inherit" })
  return made
}
/** The part for lanes with a pause before each load and store, for the test that looks at every address. No page gets it. */
export function watchLanes(
  repository: string,
  tool: string,
  out: string,
): ReturnType<typeof pause> {
  const named = `${out}-named.wasm`
  writeFileSync(named, compile(repository, "bridge", FOR_LANES))
  return pause(tool, named, out, PAUSED.loads)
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
  /** Puts the small module beside programs into the core of these builds. */
  const addBridge = (
    builds: readonly string[],
    features: readonly string[],
    allowed: Allowed,
  ): void => {
    const compiled = compile(repository, "bridge", features)
    const bridge = withMemoryPlace(withNet(finishModule(BRIDGE_SECTION, compiled, allowed)))
    for (const build of builds) {
      const core = readFileSync(join(out, build, CORE_FILE))
      save(build, CORE_FILE, withSection(core, BRIDGE_SECTION, bridge))
    }
  }
  addBridge(["plain"], [], BRIDGE)
  // No program could catch what is thrown here, and the Worker of the lanes needs the exception itself. So it has no net.
  const lanes = finishModule(LANES_FILE, compile(repository, "bridge", FOR_LANES), LANES)
  for (const build of ["plain"].concat(Object.keys(PAUSED))) save(build, LANES_FILE, lanes)
  const tool = buildPauses(repository)
  /** With names, so that a pause can say where it is. */
  const named = (crate: string): string => {
    const file = join(out, `named-${crate}.wasm`)
    writeFileSync(file, compile(repository, crate, []))
    return file
  }
  const [core, checks] = [named("core"), named("checks")]
  for (const [build, options] of Object.entries(PAUSED)) {
    mkdirSync(join(out, build), { recursive: true })
    pause(tool, core, join(out, build, "kernel"), options)
    pause(tool, checks, join(out, build, "checks"), options)
  }
  addBridge(Object.keys(PAUSED), ["checked"], COUNTING)
}

if (import.meta.main) {
  const [out] = process.argv.slice(2)
  if (!out) throw new Error("bun scripts/build-kernel.ts DIRECTORY")
  buildKernel(resolve(import.meta.dir, ".."), resolve(out))
}
