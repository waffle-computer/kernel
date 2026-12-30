/** Page calls retry a busy lock and stop waiting when they finish or fail. */
import { afterAll, expect, spyOn, test } from "bun:test"
import { ActsAs } from "../core.ts"
import { newStat, OpenFlag, ROOT_INO } from "../../../kernel/tables/files.ts"
import { Head, LOCK_WAITERS } from "../../../kernel/tables/store.ts"
import type { WatchBatch } from "../../../kernel/page/watch-batch.ts"
import { Outside } from "../../../kernel/sockets/outside.ts"
import { Errno, isVfsErrnoError } from "../../../vfs/errno.ts"
import { type PageStore, pageStore } from "./page-store.ts"
import { chooseForFile } from "../scene.ts"

await chooseForFile(afterAll)

const NOTHING = new Uint8Array()
/** Once the page fails to take its file events, with whichever core. The answer ends that. */
function failToTake({ tables, inRust }: PageStore): () => void {
  const fail = (): never => {
    throw new Error("the tables' own")
  }
  const take = inRust ? spyOn(inRust, "take") : spyOn(tables, "takeFor")
  take.mockImplementationOnce(fail)
  return () => take.mockRestore()
}
const errnoIn = (error: unknown): unknown => (isVfsErrnoError(error) ? error.errno : error)
const pageWaits = (words: Int32Array): boolean =>
  (Atomics.load(words, Head.LOCK) & LOCK_WAITERS) !== 0
function createFile(files: PageStore["files"]): number {
  const { inRust } = files
  if (!inRust) return files.open(ROOT_INO, "/new", OpenFlag.CREAT, 0o600)
  return inRust.sure(inRust.open("/new", OpenFlag.CREAT, 0o600, { acts: ActsAs.Itself }))
}
test("the page opens the file once a competing writer gives the lock back", async () => {
  const { files, words, lock, beside } = pageStore()
  const { inRust } = files
  lock.take()
  const opening = files.patient(() => createFile(files))
  while (!pageWaits(words)) await Bun.sleep(1)
  lock.drop()
  const handle = await opening
  expect(handle).toBeGreaterThan(0)
  if (inRust) expect(inRust.descriptorOf(handle)).toBeDefined()
  const file = newStat()
  expect(files.fstat(handle, file)).toBe(0)
  expect(file.ino).toBe(beside.root.look("/new").ino)
  expect(files.close(handle)).toBe(0)
})
test("a page whose file call throws doesn't wait for the lock any more", async () => {
  const { files, words, lock, beside } = pageStore()
  const failure = new Error("out of memory")
  lock.take()
  const call = files.patient(() => {
    const handle = createFile(files)
    expect(handle).toBeGreaterThan(0)
    expect(files.close(handle)).toBe(0)
    throw failure
  })
  while (!pageWaits(words)) await Bun.sleep(1)
  lock.drop()
  await expect(call).rejects.toBe(failure)
  expect(beside.root.look("/new").ino).toBeGreaterThan(0)
  expect(pageWaits(words)).toBe(false)
})
type Stop = () => Promise<void>
test.each<[what: string, listen: (store: PageStore) => Promise<Stop>]>([
  [
    "connections",
    async ({ page, core }) => {
      const outside = await Outside.start(page, { core })
      return () => outside.stop()
    },
  ],
  [
    "files that it watches",
    async ({ watches }) => {
      const leave = await watches.watch("/", { onBatch: () => {} })
      return () => leave().then(() => watches.stop())
    },
  ],
])("a page that looks for news of its %s asks for the lock when it is taken", async (_, listen) => {
  const store = pageStore()
  const { words, lock } = store
  const stop = await listen(store)
  lock.take()
  while (!pageWaits(words)) await Bun.sleep(1)
  lock.drop()
  while (pageWaits(words)) await Bun.sleep(1)
  await stop()
})
test("a page that failed to take its file events asks for the lock again when it is taken the next time", async () => {
  const store = pageStore()
  const { words, lock, beside, watches } = store
  const thrown = Promise.withResolvers<unknown>()
  const report = spyOn(globalThis, "reportError").mockImplementation(thrown.resolve)
  const heard: (string | null)[] = []
  const onBatch = ({ events }: WatchBatch): void => {
    heard.push(...events.map(({ name }) => name))
  }
  const leave = await watches.watch("/", { onBatch })
  /** The page finds the lock taken when it looks for this change. */
  const change = async (name: string): Promise<void> => {
    expect(beside.system.write(`/${name}`, NOTHING)).toBe(0)
    lock.take()
    while (!pageWaits(words)) await Bun.sleep(1)
    expect(heard).not.toContain(name)
  }
  await change("one")
  const takeAgain = failToTake(store)
  lock.drop()
  expect(String(await thrown.promise)).toContain("the tables' own")
  takeAgain()
  report.mockRestore()
  await change("two")
  lock.drop()
  while (!["one", "two"].every((name) => heard.includes(name))) await Bun.sleep(1)
  await leave()
  watches.stop()
})
test("file events that can't be taken while the lock is free are reported, and the next look has them", async () => {
  const store = pageStore()
  const { beside, watches } = store
  const thrown = Promise.withResolvers<unknown>()
  const report = spyOn(globalThis, "reportError").mockImplementation(thrown.resolve)
  const heard = Promise.withResolvers<WatchBatch>()
  const leave = await watches.watch("/", { onBatch: heard.resolve })
  const takeAgain = failToTake(store)
  expect(beside.system.write("/one", NOTHING)).toBe(0)
  expect(String(await thrown.promise)).toContain("the tables' own")
  expect((await heard.promise).events.map(({ name }) => name)).toContain("one")
  takeAgain()
  report.mockRestore()
  await leave()
  watches.stop()
})
test("a watch that is still being opened when all are stopped looks out for nothing", async () => {
  const { words, lock, watches } = pageStore()
  lock.take()
  const opening = watches.watch("/", { onBatch: () => {} }).catch(errnoIn)
  while (!pageWaits(words)) await Bun.sleep(1)
  watches.stop()
  lock.drop()
  expect(await opening).toBe(Errno.ECANCELED)
})
test("a watcher that throws while the lock is free keeps nothing from the others, nor from itself later", async () => {
  const { beside, watches } = pageStore()
  const errors: string[] = []
  const report = spyOn(globalThis, "reportError").mockImplementation((error) => {
    errors.push(String(error))
  })
  const heard: string[] = []
  const hears = (who: string, throws: boolean) => ({
    onBatch: ({ events }: WatchBatch): void => {
      heard.push(...events.map(({ name }) => `${who} ${name}`))
      if (!throws) return
      queueMicrotask(() => heard.push(...events.map(({ name }) => `later ${name}`)))
      throw new Error("the watcher's own")
    },
  })
  const leaves = [
    await watches.watch("/", hears("first", true)),
    await watches.watch("/", hears("second", false)),
  ]
  for (const name of ["one", "two", "three"]) {
    expect(beside.system.write(`/${name}`, NOTHING)).toBe(0)
    while (!heard.includes(`later ${name}`)) await Bun.sleep(1)
    // The second one hears of it in the same turn as the first.
    expect(heard.slice(0, heard.indexOf(`later ${name}`))).toContain(`second ${name}`)
  }
  report.mockRestore()
  expect(errors.length).toBeGreaterThanOrEqual(3)
  expect(new Set(errors)).toEqual(new Set(["Error: the watcher's own"]))
  for (const leave of leaves) await leave()
  watches.stop()
})
