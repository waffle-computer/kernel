/** What the page and programs do while the disk or the lock lets them wait: they never sleep, and they never look in a loop. */
import { expect, test } from "bun:test"
import { BLOCK } from "../abi/calls.ts"
import { Files } from "../combined/files.ts"
import { Kernel } from "../combined/kernel/kernel.ts"
import { DISK_OWNER, PAGE_OWNER, USER } from "../combined/kernel/layout.ts"
import { bufferOf, newMemory, storeLayout } from "../combined/kernel/memory.ts"
import { installImage, type ImageEntry, SystemImage } from "../combined/system-image.ts"
import { check } from "../files/src/shared/check.ts"
import type { SharedDisk } from "../files/src/shared/disk.ts"
import { loseDisk } from "../files/src/shared/disk-state.ts"
import { Head, type Layout, PAGE } from "../files/src/shared/layout.ts"
import { SharedLock } from "../files/src/shared/lock.ts"
import { SharedStore, stepPages } from "../files/src/shared/shared-store.ts"
import { openVolume } from "../files/src/shared/volume.ts"
import { Errno, newStat, OpenFlag, ROOT_INO } from "../files/src/store.ts"
import { MemoryFile } from "../files/test/memory-file.ts"

const PAGES = 512
const WORKER = 1
/** Any process. */
const PROCESS = 7
const LONG_MS = 60

interface Tab {
  readonly at: Layout
  readonly disk: SharedDisk
  /** The page's view, and a Worker's. */
  readonly page: Files
  readonly files: Files
}
function tab(file: MemoryFile, pages = PAGES): Tab {
  const at = storeLayout(pages)
  const memory = bufferOf(newMemory(at))
  const disk = openVolume(memory, at, DISK_OWNER + 1, file)
  const page = new Files(memory, at, PAGE_OWNER + 1)
  page.lock.mayPark = false
  return { at, disk, page, files: new Files(memory, at, WORKER) }
}
/** The disk Worker's part, until `work` is done. */
async function served<T>({ disk, page }: Tab, work: Promise<T>): Promise<T> {
  const { w } = page
  const timer = setInterval(() => {
    disk.serveLoads()
    if (w[Head.SYNC_WANT] !== w[Head.SYNC_DONE]) disk.commit()
  }, 0)
  return work.finally(() => clearInterval(timer))
}
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
/** As good as a hash here. */
const sourceFor = (text: string): Int32Array => new Int32Array(new Bun.CryptoHasher("sha256").update(text).digest().buffer.slice(0))
const entry = (name: string, version: string, size: number): ImageEntry => ({ name, source: sourceFor(`${name} ${version}`), size, at: 0, paths: [`/usr/bin/${name}`] })
const imageOf = (...entries: ImageEntry[]): SystemImage => new SystemImage({ entries, bytes: new SharedArrayBuffer(1 << 16) })
function look(files: Files, path: string): { errno: number; size: number; ino: number; row: number; aux: number; source: Int32Array } {
  const out = newStat()
  files.actFor(0, 0)
  const errno = files.stat(ROOT_INO, path, true, out)
  return { errno, size: out.size, ino: out.ino, row: out.row, aux: out.aux, source: out.source }
}

test("the page starts on a full volume, also with a program that the volume does not have", async () => {
  const file = new MemoryFile()
  const first = tab(file)
  await served(first, installImage(first.page, imageOf(entry("one", "1", 100))))
  file.limit = file.data.length + 400 * PAGE
  const put = (i: number): Promise<number> => first.files.put(`/work/${i}`, new Uint8Array(16 * PAGE).fill(1)).then(() => 0, () => 1)
  let made = 0
  while (made < 200 && (await served(first, put(made))) === 0) made++
  expect(made).toBeLessThan(200)
  first.disk.commit()
  const later = tab(file)
  const { page, files, disk } = later
  expect(page.w[Head.FULL]).not.toBe(0)
  const image = imageOf(entry("two", "1", 200), entry("one", "2", 300))
  await served(later, installImage(page, image))
  expect(look(page, "/usr/bin/two").size).toBe(200)
  expect(look(page, "/usr/bin/one").size).toBe(300)
  // For everybody else it is still full, and what they take away makes room.
  expect(await served(later, files.patient(() => files.mkdir(ROOT_INO, "/work/more", 0o755)))).toBe(-Errno.NOSPC)
  expect(await served(later, files.patient(() => files.unlink(ROOT_INO, "/work/0")))).toBe(0)
  disk.commit()
  expect(check(files)).toEqual([])
})

test("a program of another version changes in its own row, and what somebody else has put there stays", async () => {
  const file = new MemoryFile()
  const first = tab(file)
  const all = [entry("one", "1", 100), entry("two", "1", 200), entry("three", "1", 300)]
  await served(first, installImage(first.page, imageOf(...all)))
  first.files.actFor(0, 0)
  await served(first, first.files.put("/usr/bin/three", new Uint8Array(5).fill(3)))
  const before = look(first.page, "/usr/bin/one")
  const open = first.files.open(ROOT_INO, "/usr/bin/one", OpenFlag.READ, 0)
  // In the same tab, so that the rows can be compared: another order of the list, one program new, one changed.
  const image = imageOf(entry("new", "1", 50), all[2]!, all[1]!, entry("one", "2", 100))
  const two = look(first.page, "/usr/bin/two")
  await served(first, installImage(first.page, image))
  const after = look(first.page, "/usr/bin/one")
  expect([after.ino, after.row]).toEqual([before.ino, before.row])
  expect(after.source).toEqual(sourceFor("one 2"))
  expect(look(first.page, "/usr/bin/two")).toEqual(two)
  expect(look(first.page, "/usr/bin/three").size).toBe(5)
  expect(look(first.page, "/usr/bin/three").aux).toBe(0)
  first.files.close(open)
  expect(check(first.files)).toEqual([])
})

test("a program that the image no longer has goes away, and nothing else does", async () => {
  const whole = tab(new MemoryFile())
  const { page, files } = whole
  const one = entry("one", "1", 100)
  await served(whole, installImage(page, imageOf(one, entry("old", "1", 200), entry("mine", "1", 300))))
  const root = (work: () => number): Promise<number> => served(whole, files.patient(() => (files.actFor(0, 0), work())))
  // Another name of a program that stays, a file that comes from somewhere else, and one that a program has written to.
  expect(await root(() => files.link(ROOT_INO, "/usr/bin/one", ROOT_INO, "/usr/bin/again"))).toBe(0)
  expect(await root(() => files.pend("/usr/bin/later", sourceFor("later"), 400, 0o755))).toBe(0)
  await served(whole, files.put("/usr/bin/mine", new Uint8Array(5).fill(3)))
  await served(whole, installImage(page, imageOf(one)))
  const names = files.namesIn("/usr/bin")
  expect(names).toBeArray()
  expect((names as string[]).filter((name) => !name.startsWith(".")).toSorted()).toEqual(["again", "later", "mine", "one"])
  expect(look(page, "/usr/bin/later").source).toEqual(sourceFor("later"))
  expect(check(files)).toEqual([])
})

test("a link that stands where a program was does not turn its target into that program", async () => {
  const whole = tab(new MemoryFile())
  const { page, files } = whole
  await served(whole, installImage(page, imageOf(entry("one", "1", 100), entry("two", "1", 200))))
  files.actFor(0, 0)
  expect(await served(whole, files.patient(() => files.unlink(ROOT_INO, "/usr/bin/one")))).toBe(0)
  expect(await served(whole, files.patient(() => files.symlink("two", ROOT_INO, "/usr/bin/one")))).toBe(0)
  await served(whole, installImage(page, imageOf(entry("two", "2", 220), entry("one", "2", 120))))
  for (const name of ["one", "two"]) expect([look(page, `/usr/bin/${name}`).size, look(page, `/usr/bin/${name}`).source]).toEqual([220, sourceFor("two 2")])
})

test("an update of a program that was copied in halfway leaves nothing of the old one", async () => {
  const whole = tab(new MemoryFile())
  const { page, files, disk } = whole
  const old = new Uint8Array(3 * stepPages(files.at) * PAGE).fill(7)
  await served(whole, installImage(page, imageOf(entry("one", "1", old.length))))
  const { row, source } = look(page, "/usr/bin/one")
  // One step of it, and then the Worker that copies is gone.
  const before = files.w[Head.PAGES_LEFT]!
  let steps = 0
  const lock = files.lock.take.bind(files.lock)
  files.lock.take = () => {
    if (steps++ === 1) throw new Error("ended")
    return lock()
  }
  expect(() => files.fillContents(row, source, old)).toThrow("ended")
  files.lock.take = lock
  expect(files.w[Head.PAGES_LEFT]!).toBeLessThan(before)
  await served(whole, installImage(page, imageOf(entry("one", "2", 10))))
  disk.commit()
  expect(files.w[Head.PAGES_LEFT]!).toBe(before)
  expect(look(page, "/usr/bin/one").size).toBe(10)
  expect(await served(whole, page.patient(() => page.fillContents(row, sourceFor("one 2"), new Uint8Array(10).fill(1))))).toBe(0)
  const handle = page.open(ROOT_INO, "/usr/bin/one", OpenFlag.READ, 0)
  expect(page.read(handle, new Uint8Array(100), 0)).toBe(10)
  page.close(handle)
  disk.commit()
  expect(check(files)).toEqual([])
})

test("a full table of something else than files is no reason to save", () => {
  const { files } = tab(new MemoryFile())
  const asked = files.w[Head.SYNC_WANT]
  let tries = 0
  expect(files.withNames(() => (tries++, -Errno.NOSPC))).toBe(-Errno.NOSPC)
  expect([tries, files.w[Head.SYNC_WANT]]).toEqual([1, asked])
})

test("the page waits for the lock without standing still", async () => {
  const { page, at } = tab(new MemoryFile())
  const other = new SharedLock(page.w, WORKER)
  other.take()
  let ticks = 0
  const timer = setInterval(() => ticks++, 1)
  let errno: number | undefined
  const made = page.patient(() => page.makeDirs("/a/b")).then((result) => (errno = result))
  await pause(LONG_MS)
  expect(errno).toBeUndefined()
  expect(ticks).toBeGreaterThan(10)
  other.drop()
  expect(await made).toBe(0)
  clearInterval(timer)
  expect(look(page, "/a/b").errno).toBe(0)
  expect(at.pages).toBe(PAGES)
})

test("the page waits for names while the volume's file is away, and hears of it when the disk Worker is gone", async () => {
  const file = new MemoryFile()
  const first = tab(file)
  await served(first, first.page.patient(() => first.page.makeDirs("/a/b/c")))
  first.disk.commit()
  for (const isLost of [false, true]) {
    const later = tab(file)
    const { page, at } = later
    let ticks = 0
    const timer = setInterval(() => ticks++, 1)
    let errno: number | undefined
    const seen = page.patient(() => look(page, "/a/b/c").errno).then((result) => (errno = result))
    // Nobody answers.
    await pause(LONG_MS)
    expect(errno).toBeUndefined()
    expect(ticks).toBeGreaterThan(10)
    if (isLost) loseDisk(page.w, at, DISK_OWNER + 1)
    expect(await (isLost ? seen : served(later, seen))).toBe(isLost ? -Errno.IO : 0)
    clearInterval(timer)
  }
})

test("a call that needs the disk says for whom, and a process gets all bytes of a read or waits", async () => {
  const file = new MemoryFile()
  const first = tab(file)
  first.files.actFor(0, 0)
  await served(first, first.files.put("/a", new Uint8Array(16 * PAGE).fill(5)))
  first.disk.commit()
  const later = tab(file)
  const { files, disk } = later
  expect(() => look(files, "/a")).toThrow("nobody has said who waits")
  const handle = await served(later, files.patient(() => files.open(ROOT_INO, "/a", OpenFlag.READ, 0)))
  // Only the first page is there.
  expect(disk.load(files.inoOf(handle), 0, 1)).toBe(0)
  const into = new Uint8Array(16 * PAGE)
  const read = (): number => {
    files.waiter = PROCESS
    return files.waited(files.readNext(handle, into, false))
  }
  let result = read()
  expect(result).toBe(BLOCK)
  for (let tries = 0; result === BLOCK && tries < 10; tries++) {
    disk.serveLoads()
    result = read()
  }
  expect(result).toBe(into.length)
  expect(into.every((byte) => byte === 5)).toBe(true)
  files.close(handle)
})

test("contents that are larger than the cache go on where they were after each wait for room", async () => {
  const whole = tab(new MemoryFile())
  const { files } = whole
  const bytes = Uint8Array.from({ length: 3 * PAGES * PAGE + 123 }, (_, i) => (i >> 12) & 0xff)
  await served(whole, files.patient(() => files.giveDir("/work") || files.pend("/work/a", sourceFor("a"), bytes.length)))
  const { row, source } = look(files, "/work/a")
  let steps = 0
  expect(await served(whole, files.patient(() => (steps++, files.fillContents(row, source, bytes))))).toBe(0)
  expect(steps).toBeGreaterThan(3)
  const { errno, aux } = look(files, "/work/a")
  expect([errno, aux]).toEqual([0, 0])
  files.actFor(USER, USER)
  const handle = files.open(ROOT_INO, "/work/a", OpenFlag.READ, 0)
  const into = new Uint8Array(1 << 16)
  for (let at = 0; at < bytes.length; ) {
    const n = await served(whole, files.patient(() => files.readAt(handle, into, at)))
    expect(Buffer.compare(into.subarray(0, n), bytes.subarray(at, at + n))).toBe(0)
    at += n
  }
  files.close(handle)
  expect(check(files)).toEqual([])
})

test("what the disk answers to a process that has ended is not taken for an answer to the next one", async () => {
  const file = new MemoryFile()
  const first = tab(file)
  await served(first, first.page.patient(() => first.page.makeDirs("/a/b") || first.page.makeDirs("/c/d")))
  first.disk.commit()
  const later = tab(file)
  const { files, disk } = later
  const seen = (path: string): number => {
    files.waiter = PROCESS
    return files.waited(look(files, path).errno)
  }
  expect(seen("/a/b")).toBe(BLOCK)
  // Its question is still open when the next one comes.
  files.greet(PROCESS)
  let result = seen("/c/d")
  for (let tries = 0; result === BLOCK && tries < 10; tries++) {
    disk.serveLoads()
    result = seen("/c/d")
  }
  expect(result).toBe(0)
})

test("a process that ended with its Worker can still be woken, and no table hears of it", async () => {
  const at = storeLayout(PAGES)
  const memory = newMemory(at)
  SharedStore.format(bufferOf(memory), at, false)
  const [ended, other, page] = [WORKER, WORKER + 1, PAGE_OWNER].map((number) => new Kernel(memory, at, number)) as [Kernel, Kernel, Kernel]
  const slot = ended.createHost(WORKER)
  await page.recover(WORKER)
  // As when the disk or the page has an answer for it.
  other.wakeProcess(slot)
  expect(page.audit()).toEqual([])
})
