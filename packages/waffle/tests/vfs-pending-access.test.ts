import { expect, test } from "bun:test"
import { createRuntime } from "../index.js"
import { createProgramShell } from "./fixtures/program-shell.js"
import type { DescriptorTable } from "../core/descriptors.js"

test("exec_access on a pending inode does not request its bytes; exec checks the filled bytes", async () => {
  const runtime = createRuntime({
    workers: { fs: new URL("../browser/fs-worker.ts", import.meta.url) },
    filesystem: { storage: "memory" },
  })
  const tables: DescriptorTable[] = []
  const bytes = new TextEncoder().encode("invalid program")
  const identity = {
    size: BigInt(bytes.length),
    sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
  }
  try {
    const shell = await createProgramShell(runtime, tables)
    const root = await runtime.filesystem.root("/")
    let calls = 0
    const serving = runtime.filesystem.servePending(async (file) => {
      calls++
      const stage = await root.stageFile()
      await stage.write(bytes)
      await stage.finish()
      await root.fillPending(file, stage, { durability: "visible" })
    })
    try {
      await root.mkdir("bin")
      await root.createPending("bin/tool", { ...identity, mode: 0o755 })
      await root.createPending("bin/denied", { ...identity, mode: 0o644 })
      await runtime.mounts.mount({
        at: "/data",
        type: "tmpfs",
        noexec: true,
        createMountPoint: true,
      })
      const restricted = await runtime.filesystem.root("/data")
      await restricted.createPending("tool", { ...identity, mode: 0o755 })
      await restricted.close()
      expect(await shell.access("/data/tool")).toBe(-2)
      expect(await shell.access("/bin/tool")).toBe(0)
      expect(await shell.access("/bin/denied")).toBe(-2)
      expect(calls).toBe(0)
      expect(await shell.exec("/bin/tool", ["tool"])).toMatchObject({
        kind: "start-failed",
        error: "ENOEXEC",
      })
      expect(calls).toBe(1)
      expect(await shell.access("/bin/tool")).toBe(-45)
      expect(calls).toBe(1)
    } finally {
      serving.dispose()
      await root.close()
    }
  } finally {
    for (const table of tables) table.dispose()
    await runtime.dispose()
  }
})
