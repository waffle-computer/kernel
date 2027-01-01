import { cleanEnvironment } from "./environment.ts"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { constants, existsSync, realpathSync } from "node:fs"
import { access, copyFile, cp, mkdir, readFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { runOwned } from "../../packages/waffle/scripts/owned-command.ts"
import { WASI_TARGETS } from "../wasi-libc-install.ts"
import { PROBE } from "./caps.ts"
import { cache, fingerprint, publish } from "./cache.ts"
import { profiles, RUST_NIGHTLY, targetJson, writeWaffleTarget } from "./target.ts"
import { vendorCrates } from "./vendor.ts"

const clippyTools = ["cargo-clippy", "clippy-driver"] as const
const compilerComponents = ["rustc", "rust-std"] as const
const sources = "lib/rustlib/src/rust"
const compiler = "574ff7d98bd6d037e5236a8453029173b32631fd"
const here = (file: string) => join(import.meta.dir, file)
const inputs = [
  "library.ts",
  "vendor.ts",
  "target.ts",
  "libc-source/Cargo.toml",
  "libc-source/Cargo.lock",
  "libc.patch",
  "library.patch",
  "std.patch",
].map(here)

export function installedToolchain() {
  const options = { env: cleanEnvironment(), encoding: "utf8", ...PROBE } as const
  const args = ["run", RUST_NIGHTLY, "rustc", "--print", "sysroot"]
  return realpathSync(execFileSync("rustup", args, options).trim())
}

/** Describes the toolchain in `source` and names the SDK's folder for it. */
export function readToolchain(source: string) {
  const options = { env: cleanEnvironment(), encoding: "utf8", ...PROBE } as const
  const cargo = join(source, "bin/cargo")
  const version = execFileSync(join(source, "bin/rustc"), ["-Vv"], options)
  const host = version.match(/^host: (.+)$/m)?.[1]
  assert.ok(host && version.includes(`commit-hash: ${compiler}`), "unexpected SDK compiler")
  const cargoVersion = execFileSync(cargo, ["-Vv"], options)
  assert.ok(
    cargoVersion.includes(`host: ${host}`) &&
      cargoVersion.includes("commit-hash: 7941be6fb416b4cd9666aef7b858dfea25587a8c"),
    "unexpected SDK Cargo",
  )
  const specs = WASI_TARGETS.map((target) => ({
    target,
    name: profiles[target].stem + ".json",
    text: targetJson(target),
  }))
  const hasClippy = clippyTools.every((tool) => existsSync(join(source, "bin", tool)))
  const library = join(source, sources, "library")
  // Cargo puts the folder's name into the symbols of a program. So it says nothing about this
  // computer: not where the toolchain is, and not the operating system that Cargo reports.
  const key = fingerprint(
    { host, version, cargoVersion: cargoVersion.replace(/^os: .*$/m, ""), specs, hasClippy },
    inputs.concat(join(library, "Cargo.toml"), join(library, "Cargo.lock")),
  )
  return { source, host, cargo, specs, hasClippy, directory: join(cache, key) }
}

export type Toolchain = ReturnType<typeof readToolchain>

/**
 * The libraries and host tools of the compiler, as rustup lists them. What else somebody added to
 * the toolchain isn't in the folder's name, so it isn't in the folder.
 */
async function compilerFiles({ source, host }: Toolchain) {
  const list = (component: string) =>
    readFile(join(source, "lib/rustlib", `manifest-${component}-${host}`), "utf8")
  const entries = (await Promise.all(compilerComponents.map(list))).join("\n").split("\n")
  return entries
    .filter((entry) => entry.startsWith("file:lib/"))
    .map((entry) => entry.slice("file:".length))
}

/** Copies the whole compiler, so the folder outlives the toolchain that it comes from. */
export async function stageCompiler(sdk: string, tools: Toolchain) {
  // cargo-clippy finds its driver beside its own executable.
  const binaries = ["rustc"].concat(tools.hasClippy ? clippyTools : [])
  const files = binaries.map((name) => join("bin", name)).concat(await compilerFiles(tools))
  for (const file of files) {
    await mkdir(dirname(join(sdk, file)), { recursive: true })
    await copyFile(join(tools.source, file), join(sdk, file), constants.COPYFILE_FICLONE)
  }
}

async function populate(sdk: string, tools: Toolchain, offline: boolean, signal?: AbortSignal) {
  await stageCompiler(sdk, tools)
  for (const spec of tools.specs) await writeWaffleTarget(sdk, spec.target, spec.text)
  const library = join(sdk, sources, "library")
  const vendor = join(sdk, sources, "vendor")
  await cp(join(tools.source, sources, "library"), library, { recursive: true })
  await vendorCrates({
    cargo: [tools.cargo],
    project: here("libc-source"),
    directory: vendor,
    offline,
    hasVersionedDirs: false,
    env: { ...cleanEnvironment(), RUSTC: join(tools.source, "bin/rustc") },
    signal,
  })
  const env = { PATH: process.env.PATH, GIT_CEILING_DIRECTORIES: sdk }
  await runOwned(["git", "apply", here("libc.patch")], { cwd: join(vendor, "libc"), env, signal })
  await runOwned(["git", "apply", here("library.patch"), here("std.patch")], {
    cwd: library,
    env,
    signal,
  })
}

function paths(directory: string) {
  return {
    directory,
    rustc: join(directory, "bin/rustc"),
    libc: join(directory, sources, "vendor/libc"),
  }
}

async function check(directory: string, tools: Toolchain) {
  const { rustc, libc } = paths(directory)
  const sysroot = execFileSync(rustc, ["--print", "sysroot"], {
    env: cleanEnvironment(),
    encoding: "utf8",
    ...PROBE,
  })
  assert.equal(realpathSync(sysroot.trim()), realpathSync(directory))
  await access(join(directory, "lib/rustlib", tools.host, "lib"))
  for (const spec of tools.specs)
    assert.equal(await readFile(join(directory, spec.name), "utf8"), spec.text)
  for (const file of ["Cargo.toml", "Cargo.lock", "std/src/lib.rs", "core/src/lib.rs"])
    await access(join(directory, sources, "library", file))
  await access(join(libc, "Cargo.toml"))
  await access(join(libc, "src/new/waffle/process.rs"))
}

export async function stageLibrary(offline: boolean, signal?: AbortSignal) {
  try {
    const tools = readToolchain(installedToolchain())
    await publish({
      destination: tools.directory,
      signal,
      create: (scratch) => populate(scratch, tools, offline, signal),
      check: (directory) => check(directory, tools),
    })
    return { ...paths(tools.directory), host: tools.host, cargo: tools.cargo }
  } catch (error) {
    throw new Error(
      `${RUST_NIGHTLY} compiler, Cargo or rust-src staging failed. Run bun ${here("install-nightly.ts")}. ${error}`,
    )
  }
}

export type Library = Awaited<ReturnType<typeof stageLibrary>>

export function clippy(sdk: Library, env: NodeJS.ProcessEnv) {
  const [program, driver] = clippyTools.map((tool) => join(sdk.directory, "bin", tool))
  const options = { env, encoding: "utf8", ...PROBE } as const
  try {
    for (const path of [program, driver])
      assert.ok(execFileSync(path, ["-V"], options).includes(compiler.slice(0, 10)), path)
    const sysroot = execFileSync(driver, ["--print", "sysroot"], options)
    assert.equal(realpathSync(sysroot.trim()), realpathSync(sdk.directory))
    return program
  } catch (error) {
    throw new Error(`Clippy needs ${RUST_NIGHTLY}. Run bun ${here("install-nightly.ts")}. ${error}`)
  }
}

export async function privateLibrary(sdk: Library, directory: string) {
  await cp(sdk.directory, directory, {
    recursive: true,
    verbatimSymlinks: true,
    mode: constants.COPYFILE_FICLONE,
  })
  return { ...sdk, ...paths(directory) }
}
