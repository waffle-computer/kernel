/** A disk Worker stays silent, and the page starts another one while the browser still has the first one's Web Lock. */
import { afterEach, expect, test } from "bun:test"
import type {
  EraseSetup,
  MemorySetup,
  OwnDiskSetup,
} from "../../../../kernel/page/disk-messages.ts"
import { OtherLocks } from "../../../../kernel/page/needs-reload.ts"
import { startOwnDisk } from "../../../../kernel/page/start-own.ts"
import { TABLES_VERSION } from "../../../../kernel/tables-version.ts"
import { lifeLock } from "../../../../store/disk/disk-watch.ts"
import { playTime } from "../../../store/disk/played-time.ts"
import { PlayedLocks } from "../played.ts"
import { LOADED } from "../../worker/unseen-worker.ts"
import { QuietWorker } from "./quiet-worker.ts"

type AnySetup = OwnDiskSetup | MemorySetup | EraseSetup
const LIMIT_MS = 1000
const LIFE = "life"
const ERASE = { erase: true, name: "one", life: LIFE, handoffTimeoutMs: 0, programs: [] } as const
/** Before the page's answer a Worker reads no more of it than this. */
const MEMORY = { version: TABLES_VERSION, life: LIFE } as MemorySetup

let real: Worker | undefined
afterEach(() => real?.terminate())
const nextOf = (worker: Worker): Promise<unknown> =>
  new Promise((resolve, reject) => {
    worker.addEventListener("message", ({ data }) => resolve(data), { once: true })
    worker.addEventListener("error", ({ message }) => reject(new Error(message)), { once: true })
  })
/** The real script, where no lock of the page is seen. Chromium does that to a page from before a clear. */
async function withOtherLocks(): Promise<Worker> {
  const worker = (real = new Worker(new URL("../../worker/unseen-worker.ts", import.meta.url)))
  const loaded = nextOf(worker)
  worker.postMessage(new URL("../../../../kernel/page/disk-worker.ts", import.meta.url).href)
  expect(await loaded).toBe(LOADED)
  return worker
}

test.each<[string, AnySetup]>([
  ["keeps files in its memory", MEMORY],
  ["erases a volume", ERASE],
])(
  "the page doesn't take a silent Worker's lock for that of the next one, which %s and has other Web Locks",
  async (_, setup) => {
    const second = await withOtherLocks()
    using time = playTime()
    const locks = new PlayedLocks()
    const first = new QuietWorker()
    // Its end takes longer than the page waits for it.
    void locks.request(lifeLock(LIFE), {}, () => new Promise(() => {}))
    const workers = [first.asWorker, second]
    const here = nextOf(second)
    let isOver = false
    const starting = startOwnDisk(setup, {
      source: () => workers[0]!,
      makeWorker: () => workers.shift()!,
      locks,
      startLimit: { limitMs: LIMIT_MS },
    })
      .catch((error: unknown) => error)
      .finally(() => (isOver = true))
    while (workers.length > 0) await time.pass(LIMIT_MS / 2)
    expect(await here).toMatchObject({ here: true })
    const answer = nextOf(second)
    await time.pass(1)
    expect(await answer).toEqual({ otherLocks: true })
    while (!isOver) await time.pass(LIMIT_MS)
    expect(await starting).toEqual(new OtherLocks())
  },
)
