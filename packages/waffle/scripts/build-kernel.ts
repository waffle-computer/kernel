/**
 * Builds the kernel's core from `crates/kernel` and looks at what came out. `build-kernel-files.ts` puts what a page loads into the
 * package. The builds with pauses are only for tests, and before them this brings the package's own up to date.
 *
 * bun scripts/build-kernel.ts DIRECTORY
 *
 * `plain` is the module for a page. In `checked` it calls JavaScript before every access that changes memory, and in `loads`
 * before every load too, see `crates/kernel/pauses`.
 */
import { execFileSync } from "node:child_process"
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { BRIDGE_SECTION, BUILD_SECTION } from "../kernel/abi/module-shape.ts"
import { CORE_FILE, LANES_FILE } from "../kernel/core/source.ts"
import { EXCHANGE_FILE } from "../kernel/shared-memory/exchange/contract.ts"
import { cargoHint } from "../tooling/built-wasm.ts"
import {
  type Allowed,
  besideKernel,
  finishModule,
  forJavaScript,
  mustSuitJavaScript,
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
    "host.bad_caller",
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
    "host.fill_source",
    "host.pour",
    "host.asked_over",
    "host.closed",
    "host.measure",
    "host.random",
  ],
  variables: [],
}
const BRIDGE: Allowed = {
  imports: ["program.memory", "program.pages", "kernel.*", "host.*", "stage.*", "slow.*"].concat(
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

const CHECKS_FILE = "checks.wasm"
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
  target = process.env.CARGO_TARGET_DIR ?? MADE,
): Uint8Array {
  const cwd = join(repository, CRATES)
  const output = resolve(cwd, target)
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
      `The kernel's core was not built. ${cargoHint(cause)} When the linker says that the initial memory is too small, the module has data of its own: a static, a text, or an array that is looked up.`,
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
  writeFileSync(named, besideKernel(compile(repository, "bridge", FOR_LANES)))
  return pause(tool, named, out, PAUSED.loads)
}
/** The numbers that both languages share come from TypeScript. */
function writeTables(root: string): void {
  execFileSync(process.execPath, [join(root, "tooling/kernel-tables.ts")], { stdio: "inherit" })
}

/** The small module beside programs. */
function bridgeOf(
  repository: string,
  features: readonly string[] = [],
  allowed = BRIDGE,
  target?: string,
): Uint8Array {
  const compiled = compile(repository, "bridge", features, target)
  const bridge = withNet(besideKernel(finishModule(BRIDGE_SECTION, compiled, allowed)))
  mustSuitJavaScript(BRIDGE_SECTION, bridge)
  return withMemoryPlace(bridge)
}
/** The page takes a module only with the `KERNEL_BUILD` that it knows. */
const ofBuild = (module: Uint8Array, build: string): Uint8Array =>
  withSection(module, BUILD_SECTION, new TextEncoder().encode(build))
/** What is in `CORE_FILE`: the core, and the small module beside programs. */
export function coreForPage(repository: string, build: string, target?: string): Uint8Array {
  const core = forJavaScript(
    finishModule(CORE_FILE, compile(repository, "core", [], target), KERNEL),
  )
  mustSuitJavaScript(CORE_FILE, core)
  const bridge = bridgeOf(repository, [], BRIDGE, target)
  return ofBuild(withSection(core, BRIDGE_SECTION, bridge), build)
}
/** Makes what a page loads, in `out`. */
export function buildForPage(repository: string, out: string, build: string): void {
  mkdirSync(out, { recursive: true })
  writeFileSync(join(out, CORE_FILE), coreForPage(repository, build))
  // No program could catch what is thrown here, and the Worker of the lanes needs the exception itself. So it has no net.
  const lanes = besideKernel(
    finishModule(LANES_FILE, compile(repository, "bridge", FOR_LANES), LANES),
  )
  mustSuitJavaScript(LANES_FILE, lanes)
  writeFileSync(join(out, LANES_FILE), ofBuild(lanes, build))
  // The native generator emits the entire file on stdout. Running beside the crates would target Wasm.
  const manifest = join(CRATES, "exchange/Cargo.toml")
  const exchange = execFileSync(
    "cargo",
    ["run", "--locked", "--release", "--manifest-path", manifest],
    {
      cwd: repository,
      stdio: ["ignore", "pipe", "inherit"],
    },
  )
  mustSuitJavaScript(EXCHANGE_FILE, exchange)
  writeFileSync(join(out, EXCHANGE_FILE), ofBuild(exchange, build))
}
/** Brings the package's own modules up to date, as the tests do before they start, and answers which build those are. */
function buildInPackage(root: string): string {
  // A new number in TypeScript has to reach Rust first.
  writeTables(root)
  try {
    execFileSync(process.execPath, [join(root, "scripts/build-kernel-files.ts")], {
      stdio: "inherit",
    })
  } catch (cause) {
    throw new Error("The package's own modules were not built. See the error above.", { cause })
  }
  const module = new WebAssembly.Module(readFileSync(join(root, "kernel/core", CORE_FILE)))
  const [section] = WebAssembly.Module.customSections(module, BUILD_SECTION)
  if (!section) throw new Error(`the package's ${CORE_FILE} doesn't say of which build it is`)
  return new TextDecoder().decode(section)
}
/** Makes the three builds in `out`. They take the place of the package's own, so they say that they are of the same build. */
function buildKernel(root: string, out: string): void {
  const build = buildInPackage(root)
  const repository = resolve(root, "../..")
  const plain = join(out, "plain")
  buildForPage(repository, plain, build)
  // Never in a page: a second module on the same tables.
  const checks = forJavaScript(finishModule(CHECKS_FILE, compile(repository, "checks", []), KERNEL))
  writeFileSync(join(plain, CHECKS_FILE), checks)
  const tool = buildPauses(repository)
  /** With names, so that a pause can say where it is. */
  const named = (crate: string): string => {
    const file = join(out, `named-${crate}.wasm`)
    writeFileSync(file, compile(repository, crate, []))
    return file
  }
  const [core, second] = [named("core"), named("checks")]
  const bridge = bridgeOf(repository, ["checked"], COUNTING)
  for (const [name, options] of Object.entries(PAUSED)) {
    const folder = join(out, name)
    mkdirSync(folder, { recursive: true })
    const [kernel] = pause(tool, core, join(folder, "kernel"), options)
    const [checked] = pause(tool, second, join(folder, "checks"), options)
    writeFileSync(checked, forJavaScript(readFileSync(checked)))
    const whole = withSection(forJavaScript(readFileSync(kernel)), BRIDGE_SECTION, bridge)
    writeFileSync(join(folder, CORE_FILE), ofBuild(whole, build))
    for (const file of [LANES_FILE, EXCHANGE_FILE])
      copyFileSync(join(plain, file), join(folder, file))
  }
}

if (import.meta.main) {
  const [out, ...extra] = process.argv.slice(2)
  if (!out || out.startsWith("-") || extra.length > 0) {
    console.error("Usage: bun scripts/build-kernel.ts DIRECTORY")
    process.exitCode = 1
  } else buildKernel(resolve(import.meta.dir, ".."), resolve(out))
}
