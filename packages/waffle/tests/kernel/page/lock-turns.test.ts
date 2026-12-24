/** A long write takes the lock again and again. Whoever waits for the lock has it in between, however long they take to come. */
import { afterEach, expect, test } from "bun:test"
import {
  Files,
  Head,
  LOCK_WAITERS,
  OpenFlag,
  ROOT_INO,
  SharedLock,
  SharedStore,
  kernelLayout,
  newMemory,
} from "../core.ts"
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
/** A store without a disk, and what a page has of it. */
function pageStore() {
  const at = kernelLayout({ pages: 512, processes: 64 })
  const memory = newMemory(at)
  SharedStore.format(memory, at, false)
  const files = new Files(memory, at, PAGE)
  files.lock.mayPark = false
  return { files, words: new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT) }
}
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
