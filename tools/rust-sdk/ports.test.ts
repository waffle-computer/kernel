import { test } from "bun:test"
import assert from "node:assert/strict"
import { appendFile, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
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

/** An empty Cargo home whose config replaces crates.io with the crates in `archive`. */
async function archivedHome(directory: string, archive: string) {
  await mkdir(directory)
  const config = `[source.crates-io]
replace-with = "archived"
[source.archived]
directory = ${JSON.stringify(archive)}
`
  await writeFile(join(directory, "config.toml"), config)
  return { ...cleanEnvironment(), CARGO_HOME: directory }
}

for (const [project, crate] of [
  ["libc-source", "libc"],
  ["ports", "filetime-0.2.29"],
] as const)
  test(
    `the crates of ${project} come from an archive offline, and from crates.io online`,
    async () => {
      const root = await mkdtemp(join(tmpdir(), "waffle-archived-crates-"))
      const archive = join(root, "archive")
      const copy = (to: string, offline: boolean, env: NodeJS.ProcessEnv) =>
        vendorCrates({
          cargo: ["rustup", "run", RUST_NIGHTLY, "cargo"],
          project: join(import.meta.dir, project),
          directory: join(root, to),
          offline,
          hasVersionedDirs: project === "ports",
          env,
          signal,
        })
      const signal = testDeadline()
      try {
        await copy("archive", false, cleanEnvironment())
        const env = await archivedHome(join(root, "home"), archive)
        await copy("offline", true, env)
        const names = await readdir(archive)
        assert.ok(names.includes(crate))
        assert.deepEqual((await readdir(join(root, "offline"))).toSorted(), names.toSorted())

        await rm(join(archive, crate), { recursive: true })
        await assert.rejects(copy("incomplete", true, env), /rustup failed \(101\)/)
        // A project around the SDK may replace crates.io with its own crates only.
        await copy("online", false, env)
        assert.ok((await readdir(join(root, "online"))).includes(crate))
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    TEST_CAP_MS,
  )
