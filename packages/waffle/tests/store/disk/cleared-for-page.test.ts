/** When a page may say by itself that the site was cleared, and end its disk Worker: only when that Worker would end the mount too. */
import { expect, test } from "bun:test"
import { watchSign } from "../../../store/disk/disk-watch.ts"
import type { Sign } from "../../../store/disk/site-sign.ts"
import { oldSign, PlayedDatabases } from "./played-databases.ts"
import { playTime } from "./played-time.ts"

/** A disk Worker that can still speak has done it by then. */
const SURE_MS = 1000
/** Longer than any clear, and than all that a page does about one. */
const LONG_MS = 60_000
const young = (): Sign => ({ text: "young", madeAt: Date.now() })

interface Watched extends Disposable {
  readonly databases: PlayedDatabases
  readonly page: AbortController
  /** How often the page has heard for certain that the site was cleared. */
  readonly heard: () => number
  readonly pass: (ms: number) => Promise<void>
}
/** A page in played time that looks at the site's sign, before the browser has answered it. */
function watching(databases = new PlayedDatabases(), known?: Sign): Watched {
  let count = 0
  const page = new AbortController()
  const time = playTime()
  const news = { doubt: () => {}, onCleared: () => void count++ }
  void watchSign(news, page.signal, databases, known).catch(() => undefined)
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
/** What a clear can meet when the disk Worker has found the sign, and the page hasn't read it yet. */
const EARLY: readonly { when: string; clear(page: Watched, late: () => void): Promise<void> }[] = [
  {
    when: "before the browser has opened the databases for it",
    async clear({ databases }, late) {
      databases.sign = undefined
      late()
    },
  },
  {
    when: "while it waits for that, and the browser breaks it off",
    async clear({ databases }, late) {
      databases.failures = 1
      databases.sign = undefined
      late()
    },
  },
  {
    when: "while it reads the sign",
    async clear({ databases }, late) {
      late()
      while (databases.unfinished === 0) await Promise.resolve()
      databases.clears()
    },
  },
]
test.each(EARLY)(
  "a page whose site is cleared $when knows of that by the sign of its disk Worker",
  async ({ clear }) => {
    const databases = new PlayedDatabases()
    const late = Promise.withResolvers<void>()
    databases.ready = late.promise
    using page = watching(databases, databases.sign)
    await clear(page, late.resolve)
    await page.pass(LONG_MS)
    expect(page.heard()).toBe(1)
  },
)
test.each([
  { what: "opens the databases at once", failures: 0 },
  { what: "fails at first", failures: 3 },
])("the sign of the disk Worker is no clear when the browser $what", async ({ failures }) => {
  const databases = new PlayedDatabases()
  databases.failures = failures
  using page = watching(databases, databases.sign)
  await page.pass(LONG_MS)
  expect([page.heard(), databases.connected]).toEqual([0, 1])
  databases.clears()
  await page.pass(LONG_MS)
  expect(page.heard()).toBe(1)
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
