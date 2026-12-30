/** What the core in TypeScript itself does while a call waits for the disk. */
import { afterAll, expect, onTestFinished, test } from "bun:test"
import { Core } from "../core/builds.ts"
import { Files, newMemory } from "../core.ts"
import { type KernelLayout, kernelLayout } from "../../../kernel/tables/memory.ts"
import { newStat, ROOT_INO } from "../../../kernel/tables/files.ts"
import { PAGE_OWNER } from "../../../kernel/tables/layout.ts"
import { chooseForFile } from "../scene.ts"
import { NearDisk } from "./near-disk.ts"

await chooseForFile(afterAll, Core.TYPESCRIPT)

/** Its disk answers before the call that asks has even looked. */
class Prompt extends Files {
  answers = 0
  constructor(
    memory: SharedArrayBuffer,
    at: KernelLayout,
    private readonly near: NearDisk,
  ) {
    super(memory, at, PAGE_OWNER + 1)
  }
  override get isLost(): boolean {
    if (this.near?.disk.serveLoads()) this.answers++
    return super.isLost
  }
}

test("a call that needs the disk begins anew, also when the answer is there at once", async () => {
  const at = kernelLayout({ pages: 1024, processes: 32 })
  const memory = newMemory(at)
  const near = new NearDisk(memory, at)
  onTestFinished(() => near.end())
  const files = new Prompt(memory, at, near)
  await files.put("/a/b/file", new Uint8Array(3))
  near.forget()
  files.answers = 0
  let tries = 0
  const stat = newStat()
  const errno = await files.patient(() => {
    tries++
    files.actFor(0, 0)
    return files.stat(ROOT_INO, "/a/b/file", false, stat)
  })
  expect([errno, stat.size]).toEqual([0, 3])
  expect(files.answers).toBeGreaterThan(0)
  expect(tries).toBe(files.answers + 1)
})
