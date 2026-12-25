/** A long write takes the lock again and again. Whoever waits for the lock has it in between, however long they take to come. */
import { afterEach, expect, spyOn, test } from "bun:test"
import {
  Files,
  FilesInRust,
  Head,
  Kernel,
  LOCK_WAITERS,
  OpenFlag,
  PAGE_OWNER,
  PAGE_WAITS,
  ROOT_INO,
  SharedLock,
  SharedStore,
  WatchesInRust,
  kernelLayout,
} from "../core.ts"
import { watchesFor } from "../../../kernel/core-install.ts"
import { PageFiles } from "../../../kernel/page/page-files.ts"
import { PageWatches } from "../../../kernel/page/page-watch.ts"
import type { WatchBatch } from "../../../kernel/page/watch-batch.ts"
import { Outside } from "../../../kernel/sockets/outside.ts"
import { Errno, isVfsErrnoError } from "../../../vfs/errno.ts"
import { memoryFor, pageCoreFor } from "./api/memory.ts"
import { NO_END } from "./api/start-later.ts"
import { type Played, Side, STEPS } from "./lock-worker.ts"

const HANG_MS = 20_000
const [PAGE, WRITER, SLEEPER] = [1, 2, 3] as const
/** Nobody who is woken needs so long. */
const NEVER_MS = 1000
const workers: Worker[] = []
afterEach(() => {
  for (const worker of workers.splice(0)) worker.terminate()
})
const shared = (words: number): Int32Array => new Int32Array(new SharedArrayBuffer(words * 4))

function play(played: Played): Promise<number> {
  const worker = new Worker(new URL("./lock-worker.ts", import.meta.url))
  workers.push(worker)
  return new Promise((resolve, reject) => {
    worker.onmessage = ({ data }: MessageEvent<number>) => resolve(data)
    worker.onerror = ({ message }) => reject(new Error(message))
    worker.postMessage(played)
  })
}

test(
  "somebody who is slow to wake up has the lock before a long write is done",
  async () => {
    const both = { words: shared(Head.LOADS), had: shared(1) }
    const steps = play({ side: Side.Writer, owner: WRITER, ...both })
    void play({ side: Side.Sleeper, owner: SLEEPER, ...both })
    expect(await steps).toBeLessThan(STEPS)
  },
  HANG_MS,
)
/** A store without a disk, what a page has of it, and a Worker. */
function pageStore() {
  const at = kernelLayout({ pages: 512, processes: 64 })
  const { memory, core: modules } = memoryFor(at)
  SharedStore.format(memory, at, false)
  const page = new Kernel(memory, at, PAGE_OWNER)
  const core = pageCoreFor(page, modules)
  const files = new PageFiles(memory, at, NO_END, core && new FilesInRust(core))
  page.mutex.mayPark = false
  page.handles = files
  const words = new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT)
  const worker = new Kernel(memory, at, 0)
  const theirs = new Files(memory, at, worker.worker + 1)
  worker.handles = theirs
  const inRust = core && new WatchesInRust(core)
  const tables = watchesFor(page, files)
  const watches = new PageWatches(page, files, tables, inRust)
  return { page, files, words, worker, theirs, tables, inRust, watches }
}
type PageStore = ReturnType<typeof pageStore>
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
  (Atomics.load(words, Head.TURNS) & PAGE_WAITS) !== 0
test.each<[what: string, use: (files: Files) => Promise<unknown>]>([
  ["for a change of its own", ({ lock }) => lock.whenTaken(() => lock.drop())],
  [
    "for a file call",
    (files) => files.patient(() => files.open(ROOT_INO, "/new", OpenFlag.CREAT, 0o600)),
  ],
])(
  "a page, which never sleeps, has the lock %s before a long write is done",
  async (_, use) => {
    const [{ files, words }, had] = [pageStore(), shared(1)]
    const steps = play({ side: Side.Writer, owner: WRITER, words, had })
    while (files.lock.holder === 0) await Bun.sleep(1)
    await use(files)
    Atomics.store(had, 0, 1)
    expect(await steps).toBeLessThan(STEPS)
  },
  HANG_MS,
)
test("when the one who was woken never comes, the next one is woken", async () => {
  const words = shared(Head.LOADS)
  const lock = new SharedLock(words, WRITER)
  lock.take()
  const marked = Atomics.or(words, Head.LOCK, LOCK_WAITERS) | LOCK_WAITERS
  // The first one was ended between its wake and its look at the lock.
  const [ended, next] = [1, 2].map(
    () => Atomics.waitAsync(words, Head.LOCK, marked, NEVER_MS).value,
  )
  lock.drop()
  lock.stepAside()
  expect(await Promise.all([ended, next])).toEqual(["ok", "ok"])
})
test("a page's mark that another writer takes back is nobody's turn", async () => {
  const words = shared(Head.LOADS)
  const [page, first, second] = [PAGE, WRITER, SLEEPER].map((owner) => new SharedLock(words, owner))
  const ask = (): unknown => page!.nextLook(performance.now())
  first!.take()
  ask()
  const marked = Atomics.load(words, Head.LOCK)
  // Each `drop` wakes one, and so does each writer to whom nobody came. None of them ever comes.
  const asleep = Array.from(
    { length: 4 },
    () => Atomics.waitAsync(words, Head.LOCK, marked, NEVER_MS).value,
  )
  first!.drop()
  second!.take()
  ask()
  second!.drop()
  // The page doesn't come either, so this one takes its mark back.
  first!.stepAside()
  second!.stepAside()
  expect(await Promise.all(asleep)).toEqual(["ok", "ok", "ok", "ok"])
})
test("a page whose file call throws doesn't wait for the lock any more", async () => {
  const { files, words, worker } = pageStore()
  worker.lock()
  const call = files.patient(() => {
    files.lock.take()
    files.lock.drop()
    throw new Error("out of memory")
  })
  while (!pageWaits(words)) await Bun.sleep(1)
  worker.commit()
  await expect(call).rejects.toThrow("out of memory")
  expect(pageWaits(words)).toBe(false)
})
type Stop = () => Promise<void>
test.each<[what: string, listen: (store: PageStore) => Promise<Stop>]>([
  [
    "connections",
    async ({ page }) => {
      const outside = await Outside.start(page)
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
  const { words, worker } = store
  const stop = await listen(store)
  worker.lock()
  while (!pageWaits(words)) await Bun.sleep(1)
  worker.commit()
  while (pageWaits(words)) await Bun.sleep(1)
  await stop()
})
test("a page that failed to take its file events asks for the lock again when it is taken the next time", async () => {
  const store = pageStore()
  const { words, worker, theirs, watches } = store
  watchesFor(worker, theirs)
  const thrown = Promise.withResolvers<unknown>()
  const report = spyOn(globalThis, "reportError").mockImplementation(thrown.resolve)
  const heard: (string | null)[] = []
  const onBatch = ({ events }: WatchBatch): void => {
    heard.push(...events.map(({ name }) => name))
  }
  const leave = await watches.watch("/", { onBatch })
  /** The page finds the lock taken when it looks for this change. */
  const change = async (name: string): Promise<void> => {
    expect(theirs.open(ROOT_INO, `/${name}`, OpenFlag.CREAT, 0o600)).toBeGreaterThanOrEqual(0)
    worker.lock()
    while (!pageWaits(words)) await Bun.sleep(1)
    expect(heard).not.toContain(name)
  }
  await change("one")
  const takeAgain = failToTake(store)
  worker.commit()
  expect(String(await thrown.promise)).toContain("the tables' own")
  takeAgain()
  report.mockRestore()
  await change("two")
  worker.commit()
  while (!["one", "two"].every((name) => heard.includes(name))) await Bun.sleep(1)
  await leave()
  watches.stop()
})
test("file events that can't be taken while the lock is free are reported, and the next look has them", async () => {
  const store = pageStore()
  const { worker, theirs, watches } = store
  watchesFor(worker, theirs)
  const thrown = Promise.withResolvers<unknown>()
  const report = spyOn(globalThis, "reportError").mockImplementation(thrown.resolve)
  const heard = Promise.withResolvers<WatchBatch>()
  const leave = await watches.watch("/", { onBatch: heard.resolve })
  const takeAgain = failToTake(store)
  expect(theirs.open(ROOT_INO, "/one", OpenFlag.CREAT, 0o600)).toBeGreaterThanOrEqual(0)
  expect(String(await thrown.promise)).toContain("the tables' own")
  expect((await heard.promise).events.map(({ name }) => name)).toContain("one")
  takeAgain()
  report.mockRestore()
  await leave()
  watches.stop()
})
test("a watch that is still being opened when all are stopped looks out for nothing", async () => {
  const { words, worker, watches } = pageStore()
  worker.lock()
  const opening = watches.watch("/", { onBatch: () => {} }).catch(errnoIn)
  while (!pageWaits(words)) await Bun.sleep(1)
  watches.stop()
  worker.commit()
  expect(await opening).toBe(Errno.ECANCELED)
})
test("a watcher that throws while the lock is free keeps nothing from the others, nor from itself later", async () => {
  const { worker, theirs, watches } = pageStore()
  watchesFor(worker, theirs)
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
    expect(theirs.open(ROOT_INO, `/${name}`, OpenFlag.CREAT, 0o600)).toBeGreaterThanOrEqual(0)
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
