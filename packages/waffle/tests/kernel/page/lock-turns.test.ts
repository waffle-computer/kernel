/** A long write takes the lock again and again. Whoever waits for the lock has it in between, however long they take to come. */
import { afterAll, afterEach, expect, spyOn, test } from "bun:test"
import { ActsAs, SharedLock } from "../core.ts"
import { Head, LOCK_WAITERS, PAGE_WAITS } from "../../../kernel/tables/store.ts"
import { newStat, OpenFlag, ROOT_INO } from "../../../kernel/tables/files.ts"
import type { WatchBatch } from "../../../kernel/page/watch-batch.ts"
import { Outside } from "../../../kernel/sockets/outside.ts"
import { Errno, isVfsErrnoError } from "../../../vfs/errno.ts"
import { type Played, Side, STEPS } from "./lock-worker.ts"
import { type PageStore, pageStore } from "./page-store.ts"
import { chooseForFile } from "../scene.ts"

await chooseForFile(afterAll)

const HANG_MS = 20_000
const [PAGE, WRITER, SLEEPER] = [1, 2, 3] as const
/** Nobody who is woken needs so long. */
const NEVER_MS = 1000
const NOTHING = new Uint8Array()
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
type Use = (files: PageStore["files"]) => Promise<number | void>
test.each<[what: string, use: Use]>([
  ["for a change of its own", ({ lock }) => lock.whenTaken(() => lock.drop())],
  [
    "for a file call",
    async (files) => {
      const { inRust } = files
      const open = (): number => {
        if (!inRust) return files.open(ROOT_INO, "/new", OpenFlag.CREAT, 0o600)
        return inRust.sure(inRust.open("/new", OpenFlag.CREAT, 0o600, { acts: ActsAs.Itself }))
      }
      const handle = await files.patient(open)
      expect(handle).toBeGreaterThan(0)
      if (inRust) expect(inRust.descriptorOf(handle)).toBeDefined()
      return handle
    },
  ],
])(
  "a page, which never sleeps, has the lock %s before a long write is done",
  async (_, use) => {
    const [{ files, words, beside }, had] = [pageStore(), shared(1)]
    const steps = play({ side: Side.Writer, owner: WRITER, words, had })
    while (files.lock.holder === 0) await Bun.sleep(1)
    const opened = await use(files)
    Atomics.store(had, 0, 1)
    expect(await steps).toBeLessThan(STEPS)
    if (opened === undefined) return
    const file = newStat()
    expect(files.fstat(opened, file)).toBe(0)
    expect(file.ino).toBe(beside.root.look("/new").ino)
    expect(files.close(opened)).toBe(0)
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
  const { files, words, lock } = pageStore()
  lock.take()
  const call = files.patient(() => {
    files.lock.take()
    files.lock.drop()
    throw new Error("out of memory")
  })
  while (!pageWaits(words)) await Bun.sleep(1)
  lock.drop()
  await expect(call).rejects.toThrow("out of memory")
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
