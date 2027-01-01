/** What the page's calls need in a tab that nobody looks at. None of them may wait for a timer. */
import { afterAll, afterEach, expect, spyOn, test } from "bun:test"
import { ActsAs } from "../../../kernel/core/shared-numbers.ts"
import { installImage, SystemImage } from "../../../kernel/late/system-image.ts"
import { LastCalls } from "../../../kernel/page/own/last-calls.ts"
import { nextLook } from "../../../kernel/tables/lock.ts"
import { kernelLayout } from "../../../kernel/tables/memory.ts"
import { FileState, Head, LoadField, LoadState } from "../../../kernel/tables/store.ts"
import { letGo, setFileState } from "../../../store/disk/disk-hold.ts"
import { Errno, isVfsErrnoError } from "../../../vfs/errno.ts"
import { NearDisk } from "../late/near-disk.ts"
import { chooseForFile } from "../scene.ts"
import { memoryFor } from "./api/memory.ts"
import { startLater } from "./api/start-later.ts"
import { HiddenPage } from "./hidden-page.ts"
import { pageStore, pageTables } from "./page-store.ts"

await chooseForFile(afterAll)

const MIB = 2 ** 20
const DIRECTORIES = 60
/** Longer than a page looks at a taken lock in each of its turns. */
const HELD_MS = 30
const LIMIT_MS = 60_000
const errnoIn = (error: unknown): unknown => (isVfsErrnoError(error) ? error.errno : error)

let hidden: HiddenPage | undefined
let end = async (): Promise<unknown> => undefined
afterEach(async () => {
  hidden?.end()
  hidden = undefined
  await end()
  end = async () => undefined
})
const hide = (): HiddenPage => (hidden = new HiddenPage())

async function world() {
  const at = kernelLayout({ pages: 4096, processes: 32 })
  const { memory, core: modules } = memoryFor(at)
  const near = new NearDisk(memory, at, false)
  const { runtime, lastCalls, resolve } = startLater({})
  const { page: kernel, files, core } = pageTables(at, { memory, core: modules }, lastCalls)
  const image = new SystemImage({ entries: [], bytes: new SharedArrayBuffer(0) })
  await installImage(files, image)
  const none = (): void => {}
  resolve({
    kernel,
    files,
    core,
    image,
    bring: () => Promise.reject(new Error("nothing comes later here")),
    serveGraphics: none,
    dropGraphics: none,
    compileAhead: () => Promise.resolve(),
    placeCopies: none,
    remember: none,
    packedProblem: () => undefined,
    openLanes: () => Promise.reject(new Error("no program can start here")),
    stop: async () => {
      near.end()
      return true
    },
  } as never)
  end = () => runtime.dispose()
  const { w } = files
  const isAsked = (): boolean => {
    for (let row = Head.LOADS as number; row < at.undo; row += LoadField.WORDS)
      if (Atomics.load(w, row + LoadField.STATE) === LoadState.ASKED) return true
    return false
  }
  const secondsFor = async (call: () => Promise<unknown>): Promise<number> => {
    const page = hide()
    const seconds = await page.secondsFor(call, isAsked)
    page.end()
    return seconds
  }
  return { filesystem: runtime.filesystem, near, secondsFor }
}

test("control: files that are in memory", async () => {
  const { filesystem, secondsFor } = await world()
  await filesystem.writeFile("/work/project.zip", new Uint8Array(2 * MIB).fill(7))
  await filesystem.sync()
  expect(await secondsFor(() => filesystem.readFile("/work/project.zip"))).toBe(0)
  expect(await secondsFor(() => filesystem.stat("/work/project.zip"))).toBe(0)
})
test("control: a save", async () => {
  const { filesystem, secondsFor } = await world()
  await filesystem.writeFile("/work/note", "text")
  expect(await secondsFor(() => filesystem.sync())).toBe(0)
})
test("control: a call that fails", async () => {
  const { secondsFor } = await world()
  const failing = secondsFor(() => Promise.reject(new Error("as it has to"))).catch(String)
  expect(await failing).toBe("Error: as it has to")
})
test("a file that is only on the disk", async () => {
  const { filesystem, near, secondsFor } = await world()
  await filesystem.writeFile("/work/project.zip", new Uint8Array(2 * MIB).fill(7))
  await filesystem.sync()
  near.forget()
  let bytes: Uint8Array | undefined
  const seconds = await secondsFor(async () => {
    bytes = await filesystem.readFile("/work/project.zip")
  })
  expect(seconds).toBe(0)
  expect(bytes?.length).toBe(2 * MIB)
  expect(bytes?.every((byte) => byte === 7)).toBe(true)
})
test("a write in a directory that is only on the disk", async () => {
  const { filesystem, near, secondsFor } = await world()
  const path = "/work/app/source/parts/main.ts"
  await filesystem.mkdirp("/work/app/source/parts")
  await filesystem.writeFile(path, "text")
  await filesystem.sync()
  near.forget()
  expect(await secondsFor(() => filesystem.writeFile(path, "other"))).toBe(0)
  expect(await filesystem.readText(path)).toBe("other")
})
test("a file in memory, behind one that comes from the disk", async () => {
  const { filesystem, near, secondsFor } = await world()
  await filesystem.writeFile("/work/project.zip", new Uint8Array(2 * MIB).fill(7))
  await filesystem.sync()
  near.forget()
  await filesystem.writeFile("/tmp/hot", "text")
  let cold: Promise<Uint8Array | undefined> | undefined
  let hot: string | undefined
  const seconds = await secondsFor(async () => {
    cold = filesystem.readFile("/work/project.zip")
    hot = await filesystem.readText("/tmp/hot")
  })
  expect(seconds).toBe(0)
  expect(hot).toBe("text")
  expect((await cold)?.length).toBe(2 * MIB)
})
test("the names in many directories that are only on the disk", async () => {
  const { filesystem, near, secondsFor } = await world()
  for (let i = 0; i < DIRECTORIES; i++) {
    await filesystem.mkdirp(`/work/modules/${i}`)
    await filesystem.writeFile(`/work/modules/${i}/index.js`, "text")
  }
  await filesystem.sync()
  near.forget()
  let count = 0
  const seconds = await secondsFor(async () => {
    count = (await filesystem.listFiles("/work/modules")).length
  })
  expect(seconds).toBe(0)
  expect(count).toBeGreaterThanOrEqual(DIRECTORIES)
})
test("a call that waits for a volume that the page has given away, once the runtime ends", async () => {
  const at = kernelLayout({ pages: 512, processes: 32 })
  const { memory, core } = memoryFor(at)
  const near = new NearDisk(memory, at, false)
  const ending = new AbortController()
  const { files } = pageTables(at, { memory, core }, new LastCalls(LIMIT_MS, ending.signal))
  const { inRust, w } = files
  const isThere = (): Promise<number> => files.patient(() => inRust.isThere("/work/note"))
  await files.patient(() => inRust.sure(inRust.mkdir("/work", 0o755, { acts: ActsAs.Itself })))
  near.disk.commit()
  near.forget()
  near.end()
  letGo(w)
  setFileState(w, FileState.CLOSED)
  const page = hide()
  const call = isThere().catch(errnoIn)
  // Nobody answers, and no timer of the page is due.
  expect(await Promise.race([call, Bun.sleep(HELD_MS)])).toBeUndefined()
  let errno: unknown
  const seconds = await page.secondsFor(async () => {
    ending.abort()
    errno = await call
  })
  expect(seconds).toBe(0)
  expect(errno).toBe(Errno.ECANCELED)
})
test("a file call that finds the lock taken for a while", async () => {
  const { files, lock } = pageStore()
  const { inRust } = files
  lock.take()
  const page = hide()
  const call = files.patient(() => inRust.isThere("/"))
  await Bun.sleep(HELD_MS)
  expect(lock.isMarked).toBe(true)
  lock.drop()
  expect(await page.secondsFor(() => call)).toBe(0)
  expect(await call).toBe(0)
})
test("a lock that is free again before the page can wait for it", async () => {
  const words = new Int32Array(
    new SharedArrayBuffer((Head.LOCK + 1) * Int32Array.BYTES_PER_ELEMENT),
  )
  const page = hide()
  // Whoever had it is done, so nobody would wake the page.
  using waits = spyOn(Atomics, "waitAsync")
  expect(await page.secondsFor(() => nextLook(words, -Infinity, false))).toBe(0)
  expect(waits).not.toHaveBeenCalled()
})
