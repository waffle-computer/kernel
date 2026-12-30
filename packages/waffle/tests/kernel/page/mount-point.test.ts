/** Creating directories on the way to a mount is a page file operation, including on a cold volume. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { BLOCK } from "../../../kernel/abi/calls.ts"
import { Steps } from "../../../kernel/page/own/files/steps.ts"
import { USER } from "../../../kernel/tables/layout.ts"
import { chooseForFile } from "../scene.ts"
import { MemoryFile } from "../../store/memory-file.ts"
import { Disk } from "./api/files/file-runtime.ts"
import { endAll, start } from "./api/rooted/product.ts"

await chooseForFile(afterAll)
afterEach(endAll)

const saved = { filesystem: { storage: "opfs" } } as const
const point = { at: "/work/a/b/new/deep", type: "tmpfs", createMountPoint: true } as const

test("programs can write in the directories created on the way to a mount", async () => {
  const { runtime, beside } = await start()
  await runtime.mounts.mount(point)
  expect(beside.root.stat("/work/a")).toMatchObject({ uid: USER })
  expect(beside.root.stat("/work/a/b/new")).toMatchObject({ uid: USER })
  expect(beside.user.mkdir("/work/a/b/new/mine")).toBe(0)
})

async function savedVolume(): Promise<MemoryFile> {
  const file = new MemoryFile()
  const { filesystem } = await start({ disk: Disk.CALM, file, options: saved })
  await filesystem.writeFile("/work/a/b/file", "saved")
  await filesystem.sync()
  await endAll()
  return file
}

test("a mount can wait for the disk to bring the names above its mount point", async () => {
  const file = await savedVolume()
  const { runtime, filesystem } = await start({ disk: Disk.FORGETFUL, file, options: saved })
  const info = await runtime.mounts.mount(point)
  await runtime.mounts.unmount(info.id)
  expect(await filesystem.readText("/work/a/b/file")).toBe("saved")
})

test("a saved volume starts with a new mount below a cold directory", async () => {
  const file = await savedVolume()
  const mounts = [{ at: "/", type: "diskfs" }, point] as const
  const { runtime, filesystem } = await start({
    disk: Disk.FORGETFUL,
    file,
    options: { ...saved, mounts },
  })
  expect(runtime.mounts.list()).toHaveLength(2)
  expect(await filesystem.readText("/work/a/b/file")).toBe("saved")
})

test("a cancelled start does not retry a blocked mount step on either core", async () => {
  const { files } = await start()
  const stop = new AbortController()
  const steps = new Steps(files, stop.signal)
  const reason = new Error("start cancelled")
  const attempt = (): number => {
    if (stop.signal.aborted) return 0
    stop.abort(reason)
    return BLOCK
  }
  await expect(steps.attempt(attempt, USER, attempt)).rejects.toBe(reason)
})
