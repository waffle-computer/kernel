/**
 * Volumes that cannot be opened: what the page is told, and that nothing is lost by it. The codes are those of
 * `docs/storage.md` and `docs/troubleshooting.md`.
 */
import { Engine } from "../../kernel/runner/names.ts"
import type { Tab, Tabs } from "../../kernel/runner/tabs.ts"
import {
  expectFree,
  FILE,
  isKept,
  openPage,
  type PageCase,
  stopped,
  type StorePage,
  withVolume,
} from "./store-page.ts"
import { Deed, LAST_WORDS, type Told, Trouble } from "./trouble.ts"

const EBUSY = 16
const EINVAL = 22
/** `sync-write.c`, and where the page puts it. */
export const SYNC_WRITE = "sync-write"
const PROGRAM = "/tmp/sync-write"
const WRITTEN = "/tmp/written"
/** Less than a start waits for a file, and more than its first tries take. */
const HELD_MS = 1500

const NO_CODES = "errors of the start have no codes yet: page-life"
const NO_ERASE = "eraseCorrupt is not built yet: page-images"

/** What a volume can suffer, and how it is put right again if that is possible. */
interface Ill {
  readonly about: string
  /** What `ready()` and `eraseCorrupt` say. */
  readonly code: string
  readonly trouble?: Trouble
  before?(page: StorePage, volume: string): Promise<unknown>
  after?(page: StorePage, volume: string): Promise<unknown>
}
const DAMAGED: Ill = {
  about: "whose root records are damaged",
  code: "CORRUPT_DISK",
  before: ({ call }, volume) => call("order", Deed.TEAR, volume),
}
const NEWER: Ill = {
  about: "of a later version",
  code: "UNSUPPORTED_FORMAT",
  before: ({ call }, volume) => call("order", Deed.RENEW, volume),
}
const HELD: Ill = {
  about: "whose file somebody still has open",
  code: "STORAGE_HANDOFF_TIMEOUT",
  before: ({ call }, volume) => call("order", Deed.HOLD, volume),
  after: ({ call }, volume) => call("order", Deed.RELEASE, volume),
}
const UNREADABLE: Ill = {
  about: "on a device that fails at every read",
  code: "EIO",
  trouble: Trouble.UNREADABLE,
}
const LOOKUPS: readonly Ill[] = [
  { about: "when the lookup is not readable", code: "EIO", trouble: Trouble.LOOKUP_NOT_READABLE },
  { about: "when the lookup is aborted", code: "EIO", trouble: Trouble.LOOKUP_ABORTED },
  { about: "when the lookup has no room", code: "ENOSPC", trouble: Trouble.LOOKUP_NO_ROOM },
]
/** Nothing is wrong with the volume itself, so it opens afterwards. */
const CURABLE = [HELD, UNREADABLE].concat(LOOKUPS)

const starts = CURABLE.concat(DAMAGED, NEWER).flatMap((ill): PageCase[] => [
  {
    name: `a start on a volume ${ill.about} fails and changes nothing`,
    async work(t, volume) {
      const page = await withVolume(t, volume)
      const { call } = page
      if (ill !== HELD) await ill.before?.(page, volume)
      const sum = await call("order", Deed.SUM, volume)
      if (ill === HELD) await ill.before?.(page, volume)
      const failed = await call("start", volume, ill.trouble)
      await stopped(page)
      await ill.after?.(page, volume)
      t.check("the start fails", failed !== null, failed)
      await expectFree(t, page)
      const after = await call("order", Deed.SUM, volume)
      t.check("the volume has the same bytes", after === sum, { sum, after })
      if (!CURABLE.includes(ill)) return
      const again = await call("start", volume)
      t.check("it opens again", again === null && (await isKept(page)), again)
    },
  },
  {
    name: `a start on a volume ${ill.about} says ${ill.code}`,
    known: NO_CODES,
    async work(t, volume) {
      const page = await withVolume(t, volume)
      await ill.before?.(page, volume)
      const failed = await page.call("start", volume, ill.trouble)
      t.check("the code", failed?.code === ill.code, failed)
    },
  },
])

const waits: readonly PageCase[] = [
  {
    name: "a start waits for a file that somebody closes a little later",
    async work(t, volume) {
      const page = await withVolume(t, volume)
      const { call } = page
      await call("order", Deed.HOLD, volume)
      let isReady = false
      const starting = call("start", volume).then((failed) => {
        isReady = true
        return failed
      })
      await Bun.sleep(HELD_MS)
      t.check("it waits", !isReady, isReady)
      await call("order", Deed.RELEASE, volume)
      const failed = await starting
      t.check("then it starts", failed === null && (await isKept(page)), failed)
    },
  },
  {
    name: "a volume that was deleted is made anew under another name",
    async work(t, volume) {
      const page = await withVolume(t, volume)
      const { call } = page
      const before = (await call("order", Deed.NAMES, volume)) as readonly string[]
      await call("order", Deed.DELETE, volume)
      const failed = await call("start", volume)
      const after = (await call("order", Deed.NAMES, volume)) as readonly string[]
      const isRight =
        failed === null && before.length === 1 && after.length === 1 && before[0] !== after[0]
      t.check("one file with a new name", isRight, { failed, before, after })
      t.check("it is empty", (await call("read", FILE)) === null, "")
    },
  },
]

/** A start that the browser refuses storage, then one that needs none. */
async function denied(t: Tabs, volume: string, trouble: Trouble): Promise<Told | null> {
  const page = await openPage(t)
  const { call } = page
  const failed = await call("start", volume, trouble)
  t.check("the start fails", failed !== null, failed)
  await stopped(page)
  const inMemory = await call("start")
  await call("write", FILE, "in memory")
  const read = await call("read", FILE)
  t.check("a runtime in memory works", inMemory === null && read === "in memory", inMemory)
  await expectFree(t, page)
  return failed
}
const DENIALS = [
  Trouble.NO_DIRECTORY,
  Trouble.NO_HANDLES,
  Trouble.NO_VOLUME_LOCK,
  Trouble.NO_LIFE_LOCK,
]
const denials = DENIALS.flatMap((trouble): PageCase[] => [
  {
    name: `without storage (${trouble}) the page can start again in memory`,
    work: async (t, volume) => void (await denied(t, volume, trouble)),
  },
  {
    name: `without storage (${trouble}) the start says STORAGE_UNAVAILABLE`,
    known: NO_CODES,
    async work(t, volume) {
      const failed = await denied(t, volume, trouble)
      const isRight =
        failed?.name === "StorageUnavailableError" && failed.code === "STORAGE_UNAVAILABLE"
      t.check("the error", isRight, failed)
    },
  },
])

const refusals = CURABLE.concat(NEWER).map((ill): PageCase => ({
  name: `eraseCorrupt keeps a volume ${ill.about}, and says ${ill.code}`,
  known: NO_ERASE,
  async work(t, volume) {
    const page = await withVolume(t, volume)
    const { call } = page
    if (ill !== HELD) await ill.before?.(page, volume)
    const sum = await call("order", Deed.SUM, volume)
    if (ill === HELD) await ill.before?.(page, volume)
    const failed = await call("erase", volume, ill.trouble)
    await ill.after?.(page, volume)
    t.check("the code", failed?.code === ill.code, failed)
    const after = await call("order", Deed.SUM, volume)
    t.check("the volume has the same bytes", after === sum, { sum, after })
    await expectFree(t, page)
  },
}))

const erasures: readonly PageCase[] = [
  {
    name: "eraseCorrupt makes room for a new volume where one was damaged",
    known: NO_ERASE,
    async work(t, volume) {
      const page = await withVolume(t, volume)
      const { call } = page
      await DAMAGED.before!(page, volume)
      const before = await call("start", volume)
      await stopped(page)
      t.check("it was damaged", before !== null, before)
      const failed = await call("erase", volume)
      const names = (await call("order", Deed.NAMES, volume)) as readonly string[]
      t.check("it is gone", failed === null && names.length === 0, { failed, names })
      const fresh = await call("start", volume)
      const old = await call("read", FILE)
      t.check("the next start has an empty one", fresh === null && old === null, { fresh, old })
      await call("write", FILE, "kept")
      await stopped(page)
      const again = await call("start", volume)
      t.check("which keeps files", again === null && (await isKept(page)), again)
    },
  },
  {
    name: "eraseCorrupt does nothing about a volume that was never there",
    known: NO_ERASE,
    async work(t, volume) {
      const { call } = await openPage(t)
      const failed = await call("erase", volume)
      const names = (await call("order", Deed.NAMES, volume)) as readonly string[]
      t.check("nothing is there", failed === null && names.length === 0, { failed, names })
    },
  },
  {
    name: "eraseCorrupt refuses a healthy volume with EINVAL",
    known: NO_ERASE,
    async work(t, volume) {
      const page = await withVolume(t, volume)
      const { call } = page
      const sum = await call("order", Deed.SUM, volume)
      const failed = await call("erase", volume)
      const isRight = failed?.code === "EINVAL" && failed.errno === EINVAL
      t.check("the error", isRight, failed)
      const after = await call("order", Deed.SUM, volume)
      t.check("the volume has the same bytes", after === sum, { sum, after })
      const again = await call("start", volume)
      t.check("it opens as before", again === null && (await isKept(page)), again)
    },
  },
  {
    name: "eraseCorrupt refuses a volume that another tab has with EBUSY, and does not wait for it",
    known: NO_ERASE,
    async work(t, volume) {
      const [one, two] = [await withVolume(t, volume), await openPage(t)]
      const started = await one.call("start", volume)
      t.check("the first tab has it", started === null, started)
      // The first tab keeps it, so whoever waits for it gets no answer.
      const failed = await two.call("erase", volume)
      t.check("the error", failed?.code === "EBUSY" && failed.errno === EBUSY, failed)
      const locks = await two.call("locks")
      t.check("it does not wait in line", locks.length === 1, locks)
      t.check("the first tab goes on", await isKept(one), "lost")
      await stopped(one)
      const again = await two.call("start", volume)
      t.check("and leaves everything to the second", again === null && (await isKept(two)), again)
    },
  },
]

/** Says whether a tab that opens now gets the volume with all of `count` records. */
async function takesOver(t: Tabs, volume: string, count: number): Promise<Tab> {
  const next = await t.open(volume)
  const state = await t.until(next, "leading")
  const kept = await t.verify(next)
  t.check("the next tab has what was saved", kept >= count, { state, kept, count })
  return next
}
const isRefused = (work: Promise<unknown>): Promise<boolean> =>
  work.then(
    () => false,
    () => true,
  )
const hidden: readonly PageCase[] = [
  {
    name: "a tab that is closed while it is away and its program waits for the disk ends, and another gets the volume",
    async work(t, volume) {
      const tab = await t.open(volume)
      await t.record(tab)
      await tab.call("hidden", true)
      await t.until(tab, "away")
      // The program cannot save, so it counts no further.
      const waits = await tab.call<string>("diagnose")
      t.check("the program is still running", waits.includes("still running"), waits)
      await t.inTime("close", tab.call("close"))
      const { state } = await t.state(tab)
      t.check("it is closed", state === "closed", state)
      await takesOver(t, volume, 1)
    },
  },
  {
    name: "a tab that opens hidden, or is hidden while it opens, gives its place up and leaves the other one alone",
    async work(t, volume) {
      const first = await t.open(volume)
      await t.record(first)
      const second = await t.bare()
      const opening = second.call("open", volume)
      // Hidden as early as the page can say so, which is before it has seen the other tab.
      while (await isRefused(second.call("hidden", true))) await Bun.sleep(1)
      await t.until(second, "away")
      void opening.catch(() => undefined)
      const before = await t.said(first)
      const after = await t.more(first, before)
      t.check("the first tab goes on", after > before, { before, after })
      // By now its disk Worker, if it had one, would be in line.
      const locks = await second.page.evaluate(async () => {
        const { held = [], pending = [] } = await navigator.locks.query()
        return { held: held.length, pending: pending.map(({ name }) => name) }
      })
      const waiting = locks.pending.filter((name) => name?.startsWith("volume:"))
      t.check("it does not wait in line", waiting.length === 0, locks)
      await first.call("close")
      await Bun.sleep(500)
      t.check("nobody sees it, so it takes nothing", (await t.state(second)).state === "away", "")
      await second.call("hidden", false)
      await t.until(second, "leading")
      const kept = await t.verify(second)
      t.check("it has what was saved", kept >= after, { kept, after })
    },
  },
]
/** On a disk that refuses every flush from this write on. Linux gives the error to whoever asked for a safe write. */
const HOW = ["plain", "fsync", "O_SYNC", "O_DSYNC", "O_SYNC and pwrite", "O_SYNC after F_SETFL"]
const syncs = HOW.map((how): PageCase => {
  const isSafe = how !== "plain"
  const expected = isSafe ? "EIO\n" : "done\n"
  return {
    name: `a write (${how}) on a disk that cannot flush ${isSafe ? "fails with EIO" : "succeeds"}`,
    async work(t, volume) {
      const page = await withVolume(t, volume)
      const { call } = page
      await call("start", volume)
      await call("install", SYNC_WRITE, PROGRAM)
      const healthy = await call("run", PROGRAM, how, "all is well")
      await stopped(page)
      t.check("a healthy disk takes it", healthy === "done\n", healthy)
      const failed = await call("start", volume, Trouble.NO_FLUSH)
      t.check("the disk is still well", failed === null, failed)
      const told = await call("run", PROGRAM, how, LAST_WORDS)
      t.check("what the program hears", told === expected, told)
    },
  }
})
const full: readonly PageCase[] = [
  {
    name: "on a full disk nothing is lost, a file can be deleted, and all is saved once there is room, without anybody asking",
    async work(t, volume) {
      const page = await withVolume(t, volume)
      const { call } = page
      await call("start", volume)
      await call("install", SYNC_WRITE, PROGRAM)
      await stopped(page)
      const failed = await call("start", volume, Trouble.FULL)
      t.check("the disk still has room", failed === null, failed)
      const wrote = await call("run", PROGRAM, "plain", LAST_WORDS)
      t.check("the write is accepted", wrote === "done\n", wrote)
      const told = await call("run", PROGRAM, "only fsync", "")
      t.check("whoever asks hears why", told === "No space left on device\n", told)
      const kept = await call("read", WRITTEN)
      t.check("the bytes are still there", kept === LAST_WORDS, kept)
      await call("remove", FILE)
      const gone = await call("read", FILE)
      t.check("a file can be deleted", gone === null, gone)
      await call("go")
      await call("reached")
      // Without the last save of a page that is left.
      const next = await openPage(t)
      await page.close()
      const again = await next.call("start", volume)
      t.check("the volume opens", again === null, again)
      const saved = {
        written: await next.call("read", WRITTEN),
        gone: await next.call("read", FILE),
      }
      t.check("all is saved", saved.written === LAST_WORDS && saved.gone === null, saved)
      await stopped(next)
    },
  },
]

const SPARE_BYTES = 2 ** 20
/** So long the disk Worker may take to begin with it, and how often a case looks. */
const SPARE_MS = 10_000
const LOOK_MS = 20
async function spareOf({ call }: StorePage, volume: string, expected: unknown): Promise<unknown> {
  const end = performance.now() + SPARE_MS
  let size = await call("order", Deed.SPARE, volume)
  while (size !== expected && performance.now() < end) {
    await Bun.sleep(LOOK_MS)
    size = await call("order", Deed.SPARE, volume)
  }
  return size
}
/** Without it Firefox opens none of the site's files for writing again when a page was left on a full device. */
const spare: readonly PageCase[] = [
  {
    name: "Firefox has room for itself on a full device: an open volume keeps some, and gives it back when the page is left",
    async work(t, volume) {
      const isFirefox = t.engine === Engine.Firefox
      const page = await openPage(t)
      const { call } = page
      await call("start", volume)
      await call("write", FILE, "kept")
      const kept = await spareOf(page, volume, isFirefox ? SPARE_BYTES : null)
      t.check("the room", kept === (isFirefox ? SPARE_BYTES : null), kept)
      await page.reload()
      const left = await call("order", Deed.SPARE, volume)
      t.check("the room after that", left === (isFirefox ? 0 : null), left)
      const again = await call("start", volume)
      t.check("the volume opens", again === null && (await isKept(page)), again)
      await stopped(page)
    },
  },
]

export const PAGE_CASES: readonly PageCase[] = denials.concat(
  syncs,
  full,
  spare,
  waits,
  starts,
  erasures,
  refusals,
  hidden,
)
