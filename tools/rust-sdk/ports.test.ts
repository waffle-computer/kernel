import { Glob } from "bun"
import { test } from "bun:test"
import assert from "node:assert/strict"
import {
  appendFile,
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"
import { TEST_CAP_MS, testDeadline } from "./caps.ts"
import { cleanEnvironment } from "./environment.ts"
import { stagePorts, vendor } from "./ports.ts"
import { RUST_NIGHTLY } from "./target.ts"
import { vendorCrates } from "./vendor.ts"

test(
  "port staging rejects changed registry sources before publication and on reuse",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "waffle-port-cache-"))
    const signal = testDeadline()
    const supply = (inputs: string) => vendor(inputs, false, signal)
    const mismatch = /SDK port sources differ from the pinned digest/
    try {
      // Cargo vendor can accept changed archive contents under the original package checksum.
      const stale = async (inputs: string) => {
        await supply(inputs)
        await appendFile(join(inputs, "filetime-0.2.29/src/lib.rs"), "\n// stale archive\n")
      }
      await assert.rejects(stagePorts(root, signal, stale), mismatch)
      const entries = await readdir(join(root, "ports"), { withFileTypes: true })
      assert.ok(entries.every((entry) => entry.isFile() && entry.name.endsWith(".lock")))

      const config = await stagePorts(root, signal, supply)
      await appendFile(config, "\n# changed after publication\n")
      await assert.rejects(stagePorts(root, signal, supply), mismatch)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
  TEST_CAP_MS,
)

const LIBC = join(import.meta.dir, "libc-source")
const cargoHome = process.env.CARGO_HOME ?? join(homedir(), ".cargo")

/** The only file in Cargo's registry folder that `pattern` finds. */
async function cached(pattern: string) {
  const [path] = await Array.fromAsync(
    new Glob(pattern).scan({ cwd: join(cargoHome, "registry"), absolute: true, dot: true }),
  )
  assert.ok(path, pattern)
  return path
}

/** Puts the crates of a lockfile, which Cargo has fetched, into a local registry. */
async function archive(registry: string, project: string) {
  const text = await readFile(join(project, "Cargo.lock"), "utf8")
  const lock = Bun.TOML.parse(text) as {
    package: { name: string; version: string; source?: string }[]
  }
  for (const { name, version, source } of lock.package) {
    if (!source) continue
    const crate = `${name}-${version}.crate`
    await copyFile(await cached(`cache/*/${crate}`), join(registry, crate))
    const entry = await cached(`index/*/.cache/**/${name}`)
    // Cargo keeps each version's line of the index between two NUL bytes.
    const lines = (await readFile(entry, "utf8")).split("\0")
    const line = lines.find((item) => item.startsWith("{") && JSON.parse(item).vers === version)
    assert.ok(line, crate)
    const index = join(registry, "index", entry.slice(entry.lastIndexOf("/.cache/") + 8))
    await mkdir(dirname(index), { recursive: true })
    await appendFile(index, line + "\n")
  }
}

/** Writes a Cargo config that replaces crates.io. In the environment, the path to it is relative. */
async function replaceCrates(directory: string, source: string) {
  await mkdir(directory, { recursive: true })
  const config = `[source.crates-io]
replace-with = "archived"
[source.archived]
${source}
`
  await writeFile(join(directory, "config.toml"), config)
  return { ...cleanEnvironment(), CARGO_HOME: relative(process.cwd(), directory) }
}

test(
  "offline staging takes the SDK's crates from the archive that Cargo's home names",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "waffle-archived-crates-"))
    const signal = testDeadline()
    const libc = (to: string, options: { offline: boolean; env: NodeJS.ProcessEnv }) =>
      vendorCrates({
        cargo: ["rustup", "run", RUST_NIGHTLY, "cargo"],
        project: join(root, "project/libc-source"),
        directory: join(root, to),
        hasVersionedDirs: false,
        signal,
        ...options,
      })
    try {
      // The project around this copy has only its own crates, which are none.
      await cp(LIBC, join(root, "project/libc-source"), { recursive: true })
      await mkdir(join(root, "own"))
      await replaceCrates(
        join(root, "project/.cargo"),
        `directory = ${JSON.stringify(join(root, "own"))}`,
      )
      for (const offline of [false, true]) {
        await libc("cached", { offline, env: cleanEnvironment() })
        await rm(join(root, "cached/libc"), { recursive: true })
      }
      await vendor(join(root, "ports"), false, signal)

      const registry = join(root, "registry")
      await mkdir(registry)
      for (const project of [LIBC, join(import.meta.dir, "ports")]) await archive(registry, project)
      const source = `local-registry = ${JSON.stringify(registry)}`
      const env = await replaceCrates(join(root, "home"), source)
      await libc("archived", { offline: true, env })
      await stagePorts(root, signal, (inputs) => vendor(inputs, true, signal, env))

      await rm(join(registry, "libc-0.2.191.crate"))
      const empty = await replaceCrates(join(root, "empty"), source)
      await assert.rejects(libc("missing", { offline: true, env: empty }), /rustup failed \(101\)/)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
  TEST_CAP_MS,
)
