import { expect, test } from "bun:test"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { nodeWorkers } from "../adapter/node-workers.js"
import { createRuntime, Errno } from "../index.js"
import { rejection } from "./fixtures/catalog-mount-harness.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.js"
import { makeHostScratch } from "./support/host-tree.js"

test.skipIf(process.platform !== "linux")(
  "nodeWorkers serves a Linux host directory from an explicit startup list",
  async () => {
    const scratch = makeHostScratch()
    const host = nodeWorkers()
    const runtime = createRuntime({
      workers: host,
      mounts: [
        { at: "/", type: "tmpfs" },
        { at: "/work", type: "host", hostPath: scratch.path },
      ],
    })
    try {
      await runtime.filesystem.ready()
      writeFileSync(join(scratch.path, "in"), "from Linux")
      const bytes = await runtime.filesystem.readFile("/work/in")
      if (!bytes) throw new Error("Missing host input")
      await runtime.filesystem.writeFile("/work/out", bytes)
      expect(readFileSync(join(scratch.path, "out"), "utf8")).toBe("from Linux")
      const second = runtime.mounts.mount({ type: "host", at: "/other", hostPath: scratch.path })
      expect(await rejection(second)).toMatchObject({ errno: Errno.EBUSY })
      expect(await runtime.filesystem.lookup("/other")).toBeUndefined()
    } finally {
      await runtime.dispose()
      await host.exited()
      scratch.remove()
    }
    expect(host.running).toBe(0)
  },
  SUBPROCESS_TEST_MS,
)
