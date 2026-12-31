import { test } from "bun:test"
import assert from "node:assert/strict"
import { appendFile, mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { TEST_CAP_MS, testDeadline } from "./caps.ts"
import { stagePorts, vendor } from "./ports.ts"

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
