import assert from "node:assert/strict"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { join, relative } from "node:path"
import { runOwned } from "../../packages/waffle/scripts/owned-command.ts"
import { cache, fingerprint, inventory, publish } from "./cache.ts"
import { cleanEnvironment } from "./environment.ts"
import { withStopSignal } from "./stop-signal.ts"
import { RUST_NIGHTLY } from "./target.ts"
import { vendorCrates } from "./vendor.ts"

const source = join(import.meta.dir, "ports")
const lock = join(source, "Cargo.lock")
const crates = [
  "backtrace",
  "chrono",
  "errno",
  "filetime",
  "getrandom",
  "mio",
  "nix",
  "num_cpus",
  "rustix",
  "socket2",
  "tokio",
  "walkdir",
]
const patches = crates.map((name) => join(import.meta.dir, name + ".patch"))
const { package: packages } = Bun.TOML.parse(await readFile(lock, "utf8")) as {
  package: { name: string; version: string }[]
}
/** The staged releases, in lockfile order. */
export const ports = packages.filter((pkg) => crates.includes(pkg.name))
const config = ".cargo/config.toml"
// Computed from the checksum-verified registry archives after patching,
// including the generated config. Cargo can reuse a stale archive when offline.
const expectedSources = "4e884272eb40f3ce63b7c2a39c3765e45f2c34b71695136c94236d55248d7380"

function contents(directory: string) {
  const files = ports.flatMap(({ name, version }) =>
    inventory(join(directory, `${name}-${version}`)),
  )
  files.push(join(directory, config))
  return fingerprint(
    files.map((path) => relative(directory, path)),
    files,
  )
}

export function vendor(
  inputs: string,
  offline: boolean,
  signal: AbortSignal,
  env = cleanEnvironment(),
) {
  return vendorCrates({
    cargo: ["rustup", "run", RUST_NIGHTLY, "cargo"],
    project: source,
    directory: inputs,
    offline,
    hasVersionedDirs: true,
    env,
    signal,
  })
}

type Vendor = (inputs: string) => Promise<void>

async function populate(directory: string, revision: string, supply: Vendor, signal: AbortSignal) {
  const inputs = join(directory, "inputs")
  await supply(inputs)
  const lines = ["[patch.crates-io]"]
  for (const { name: pkg, version } of ports) {
    const name = `${pkg}-${version}`
    const crate = join(directory, name)
    await rename(join(inputs, name), crate)
    await rm(join(crate, ".cargo-checksum.json"))
    // Cargo omits the source for path patches. Build metadata records the port
    // revision in the consumer lock while still satisfying exact requirements.
    const manifest = join(crate, "Cargo.toml")
    const original = await readFile(manifest, "utf8")
    const pinned = original.replace(
      `version = "${version}"`,
      `version = "${version}+waffle.${revision}"`,
    )
    assert.notEqual(pinned, original)
    await writeFile(manifest, pinned)
    lines.push(`"${name}" = { package = "${pkg}", path = "${name}" }`)
  }
  await rm(inputs, { recursive: true })
  const env = { PATH: process.env.PATH, GIT_CEILING_DIRECTORIES: directory }
  await runOwned(["git", "apply"].concat(patches), { cwd: directory, env, signal })
  await mkdir(join(directory, ".cargo"))
  await writeFile(join(directory, config), lines.join("\n") + "\n")
}

export async function stagePorts(root: string, signal: AbortSignal, supply: Vendor) {
  const revision = fingerprint(ports, [lock].concat(patches))
  const key = fingerprint(revision, [
    import.meta.path,
    join(import.meta.dir, "vendor.ts"),
    join(source, "Cargo.toml"),
  ])
  const destination = join(root, "ports", key)
  await publish({
    destination,
    signal,
    create: (scratch) => populate(scratch, revision, supply, signal),
    check: async (dir) => {
      assert.equal(contents(dir), expectedSources, "SDK port sources differ from the pinned digest")
    },
  })
  return join(destination, config)
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  if (args.length && (args.length !== 1 || args[0] !== "--offline"))
    throw new Error("Usage: bun tools/rust-sdk/ports.ts [--offline]")
  const path = await withStopSignal((signal) =>
    stagePorts(cache, signal, (inputs) => vendor(inputs, args.length > 0, signal)),
  )
  console.log(path)
}
