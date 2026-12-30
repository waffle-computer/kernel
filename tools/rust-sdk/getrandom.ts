import assert from "node:assert/strict"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { join, relative } from "node:path"
import { runOwned } from "../../packages/waffle/scripts/owned-command.ts"
import { cache, fingerprint, inventory, publish } from "./cache.ts"
import { cleanEnvironment } from "./environment.ts"
import { withStopSignal } from "./stop-signal.ts"
import { RUST_NIGHTLY } from "./target.ts"

const source = join(import.meta.dir, "getrandom")
const patch = source + ".patch"
const config = ".cargo/config.toml"
const versions = ["0.2.17", "0.3.4", "0.4.3"]

function contents(directory: string) {
  const files = versions.flatMap((version) => inventory(join(directory, `getrandom-${version}`)))
  files.push(join(directory, config))
  return fingerprint(
    files.map((path) => relative(directory, path)),
    files,
  )
}

async function populate(
  directory: string,
  revision: string,
  offline: boolean,
  signal: AbortSignal,
) {
  const inputs = join(directory, "inputs")
  const args = [
    "rustup",
    "run",
    RUST_NIGHTLY,
    "cargo",
    "vendor",
    "--locked",
    "--quiet",
    "--versioned-dirs",
    inputs,
  ]
  if (offline) args.push("--offline")
  await runOwned(args, { cwd: source, env: cleanEnvironment(), signal })

  const lines = ["[patch.crates-io]"]
  for (const version of versions) {
    const name = `getrandom-${version}`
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
    lines.push(`"${name}" = { package = "getrandom", path = "${name}" }`)
  }
  await rm(inputs, { recursive: true })
  const env = { PATH: process.env.PATH, GIT_CEILING_DIRECTORIES: directory }
  await runOwned(["git", "apply", patch], { cwd: directory, env, signal })
  await mkdir(join(directory, ".cargo"))
  await writeFile(join(directory, config), lines.join("\n") + "\n")
  await writeFile(join(directory, "sources.sha256"), contents(directory))
}

async function stage(offline: boolean, signal: AbortSignal) {
  const revision = fingerprint(versions, [join(source, "Cargo.lock"), patch])
  const key = fingerprint(revision, [import.meta.path, join(source, "Cargo.toml")])
  const destination = join(cache, "getrandom", key)
  await publish({
    destination,
    signal,
    create: (scratch) => populate(scratch, revision, offline, signal),
    check: async (dir) =>
      assert.equal(contents(dir), await readFile(join(dir, "sources.sha256"), "utf8")),
  })
  return join(destination, config)
}

const args = process.argv.slice(2)
if (args.length && (args.length !== 1 || args[0] !== "--offline"))
  throw new Error("Usage: bun tools/rust-sdk/getrandom.ts [--offline]")
console.log(await withStopSignal((signal) => stage(args.length > 0, signal)))
