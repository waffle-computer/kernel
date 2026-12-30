/** When a page may say by itself that the site was cleared, and end its disk Worker: only when that Worker would end the mount too. */
import { expect, test } from "bun:test"
import { watchSign, watchSite } from "../../../store/disk/disk-watch.ts"
import { layoutOf } from "../../../kernel/tables/store.ts"
import type { Sign } from "../../../store/disk/site-sign.ts"
import { oldSign, PlayedDatabases } from "./played-databases.ts"
import { playTime } from "./played-time.ts"

/** A disk Worker that can still speak has done it by then. */
const SURE_MS = 1000
/** Longer than any clear, and than all that a page does about one. */
const LONG_MS = 60_000
const young = (): Sign => ({ text: "young", madeAt: Date.now() })

const tables = (): Int32Array =>
  new Int32Array(
    new SharedArrayBuffer(layoutOf({ inodes: 16, dentries: 32, handles: 4, pages: 4 }).bytes),
  )
/** They answer nothing before the test lets them. */
class HeldDatabases extends PlayedDatabases {
  private readonly held = Promise.withResolvers<void>()
  override ready = this.held.promise
  letGo(): void {
    this.held.resolve()
  }
}

interface Watched extends Disposable {
  readonly databases: PlayedDatabases
  readonly page: AbortController
  /** How often the page has heard for certain that the site was cleared. */
  readonly heard: () => number
  readonly pass: (ms: number) => Promise<void>
}
/** A page in played time that looks at the site's sign, before the browser has answered it. */
function watching(databases = new PlayedDatabases(), known?: Promise<Sign>): Watched {
  let count = 0
  const page = new AbortController()
  const time = playTime()
  const onCleared = (): void => void count++
  const watch = known
    ? watchSite(tables(), page.signal, databases, onCleared, known)
    : watchSign({ doubt: () => {}, onCleared }, page.signal, databases)
  void watch.catch(() => undefined)
  const end = (): void => {
    page.abort()
    time[Symbol.dispose]()
  }
  return { databases, page, heard: () => count, pass: time.pass, [Symbol.dispose]: end }
}
async function watched(databases?: PlayedDatabases): Promise<Watched> {
  const all = watching(databases)
  await all.pass(SURE_MS)
  return all
}

test.each([
  { what: "its databases are gone", sign: undefined },
  { what: "a new tab has made them again", sign: oldSign("second") },
])(
  "a page knows of a clear when $what, once its disk Worker had time to say it",
  async ({ sign }) => {
    using page = await watched()
    const { databases, heard, pass } = page
    databases.sign = sign
    databases.ends()
    await pass(SURE_MS / 2)
    expect(heard()).toBe(0)
    await pass(LONG_MS)
    expect(heard()).toBe(1)
  },
)
test("it knows it also when the browser answers only long after the clear", async () => {
  using page = await watched()
  const { databases, heard, pass } = page
  databases.failures = Infinity
  databases.clears()
  await pass(LONG_MS)
  expect(heard()).toBe(0)
  databases.failures = 0
  await pass(LONG_MS)
  expect(heard()).toBe(1)
})

/** What can happen to a site that nobody clears. */
const WELL: readonly { what: string; happens(page: Watched): void | Promise<void> }[] = [
  { what: "ends the connection", happens: ({ databases }) => databases.ends() },
  {
    what: "ends the connection again and again",
    async happens({ databases, pass }) {
      for (let i = 0; i < 20; i++) {
        databases.ends()
        await pass(SURE_MS / 4)
      }
    },
  },
  {
    what: "ends the connection and then fails for a while",
    async happens({ databases, pass }) {
      databases.failures = Infinity
      databases.ends()
      await pass(LONG_MS)
      databases.failures = 0
    },
  },
  {
    what: "ends the connection and never answers a question for the names",
    happens({ databases }) {
      databases.lost = Infinity
      databases.ends()
    },
  },
  {
    what: "ends the connection and answers only later than any clear takes",
    async happens({ databases, pass }) {
      const late = Promise.withResolvers<void>()
      databases.ready = late.promise
      databases.ends()
      await pass(LONG_MS)
      late.resolve()
    },
  },
  {
    what: "says for a moment that there are no databases",
    async happens({ databases, pass }) {
      const { sign } = databases
      databases.clears()
      await pass(SURE_MS / 2)
      databases.sign = sign
    },
  },
]
const SIGNS = [
  { which: "an old sign", make: () => oldSign("first") },
  { which: "a sign that was made just now", make: young },
  { which: "a sign that this page makes itself", make: () => undefined },
]
test.each(SIGNS.flatMap((sign) => WELL.map((one) => ({ ...sign, ...one }))))(
  "a volume with $which stays when the browser $what",
  async ({ make, happens }) => {
    const databases = new PlayedDatabases()
    databases.sign = make()
    using page = await watched(databases)
    const { text } = databases.sign!
    await happens(page)
    await page.pass(LONG_MS)
    expect(page.heard()).toBe(0)
    // Without this the page would have heard nothing because it had stopped looking.
    expect(databases.sign!.text).toBe(text)
    databases.lost = 0
    databases.sign = oldSign("after a clear")
    databases.ends()
    await page.pass(LONG_MS)
    expect(page.heard()).toBe(1)
  },
)

test("a first answer that comes late, or not at the first try, is no clear", async () => {
  const databases = new PlayedDatabases()
  const late = Promise.withResolvers<void>()
  databases.ready = late.promise
  databases.failures = 1
  databases.sign = undefined
  using page = watching(databases)
  await page.pass(LONG_MS)
  late.resolve()
  await page.pass(LONG_MS)
  expect([page.heard(), databases.connected]).toEqual([0, 1])
})
test("a connection that ends before the first answer is no clear", async () => {
  using page = watching()
  const { databases, heard, pass } = page
  while (databases.unfinished === 0) await Promise.resolve()
  databases.ends()
  await pass(LONG_MS)
  expect([heard(), databases.connected]).toEqual([0, 1])
})
test("another tab that makes the databases before this page does is no clear", async () => {
  const databases = new PlayedDatabases()
  databases.sign = undefined
  const late = Promise.withResolvers<void>()
  databases.ready = late.promise
  using page = watching(databases)
  databases.sign = young()
  late.resolve()
  await page.pass(LONG_MS)
  databases.ends()
  await page.pass(LONG_MS)
  expect([page.heard(), databases.connected]).toEqual([0, 1])
})
/** Where a clear can meet the page's first look, when the disk Worker has found the sign before it. */
const EARLY: readonly { when: string; clear(databases: HeldDatabases): Promise<void> }[] = [
  { when: "before the browser answers the page", clear: async (databases) => databases.clears() },
  {
    when: "while the page asks, and the browser breaks that off",
    async clear(databases) {
      databases.failures = 1
      databases.clears()
    },
  },
  {
    when: "while the page reads the sign",
    async clear(databases) {
      databases.letGo()
      while (databases.unfinished === 0) await Promise.resolve()
      databases.clears()
    },
  },
]
/** The disk Worker tells its sign before the page has its own, or long after that. */
const TELLS_AT_MS = [0, LONG_MS]
test.each(EARLY.flatMap((one) => TELLS_AT_MS.map((tellsAt) => ({ ...one, tellsAt }))))(
  "a page whose site is cleared $when hears of it by the sign of its disk Worker, which comes after $tellsAt ms",
  async ({ clear, tellsAt }) => {
    const known = Promise.withResolvers<Sign>()
    const databases = new HeldDatabases()
    const before = databases.sign!
    using page = watching(databases, known.promise)
    await clear(databases)
    databases.letGo()
    await page.pass(tellsAt)
    expect(page.heard()).toBe(0)
    known.resolve(before)
    await page.pass(SURE_MS / 2)
    expect(page.heard()).toBe(0)
    await page.pass(LONG_MS)
    expect(page.heard()).toBe(1)
  },
)
test.each([0, 3])(
  "the same sign from the disk Worker is no clear, also when %p looks of the page fail",
  async (failures) => {
    const databases = new PlayedDatabases()
    databases.failures = failures
    using page = watching(databases, Promise.resolve(databases.sign!))
    await page.pass(LONG_MS)
    expect([page.heard(), databases.connected]).toEqual([0, 1])
    databases.clears()
    await page.pass(LONG_MS)
    expect(page.heard()).toBe(1)
  },
)
test("a page that has ended doesn't hear that its disk Worker had another sign", async () => {
  using all = watching(new PlayedDatabases(), Promise.resolve(oldSign("another")))
  await all.pass(SURE_MS / 2)
  all.page.abort()
  await all.pass(LONG_MS)
  expect(all.heard()).toBe(0)
})
test("a page that ends between its two looks hears nothing more", async () => {
  using all = await watched()
  const { databases, page, heard, pass } = all
  databases.clears()
  await pass(SURE_MS / 2)
  page.abort()
  await pass(LONG_MS)
  expect(heard()).toBe(0)
})
