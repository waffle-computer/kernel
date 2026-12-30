/** What a page knows of the programs that earlier pages have vouched for, whatever the browser's database does. */
import { afterEach, expect, test } from "bun:test"
import { WAFFLIFY_REVISION } from "../../../core/wasi/prepared-receipt.ts"
import { hexOf, sourceOf } from "../../../kernel/late/source.ts"
import { SystemImage } from "../../../kernel/late/system-image.ts"
import { FOREIGN, makeVouched } from "../../../kernel/late/vouched.ts"
import {
  type Book,
  MOST_ROWS,
  Remembered,
  type Row,
  surplus,
} from "../../../kernel/page/own/remembered.ts"
import { PACK_VERSION } from "../../../kernel/worker/packed.ts"
import { NONE } from "../../../kernel/tables/layout.ts"
import { SOURCE_WORDS } from "../../../kernel/tables/files.ts"

const TODAY = Math.floor(Date.now() / 86_400_000)
const bytesOf = (text: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(text)
const contentsOf = async (text: string) => ({
  source: await sourceOf(bytesOf(text)),
  size: text.length,
})
/** As a page wrote it so many days ago. */
async function rowOf(text: string, more: Partial<Row> = {}): Promise<Row> {
  const { source, size } = await contentsOf(text)
  const now = { tool: WAFFLIFY_REVISION, version: PACK_VERSION, day: TODAY }
  return { sha256: hexOf(source), size, ...now, ...more }
}

let ended = new AbortController()
afterEach(() => {
  ended.abort()
  ended = new AbortController()
})
interface Answers {
  /** What it says when it is asked, or never. */
  readonly read?: () => Promise<readonly unknown[]>
  readonly write?: () => Promise<void>
}
/** A page whose system has the program `system`. */
async function pageWith({ read = async () => [], write = async () => {} }: Answers = {}) {
  const system = await contentsOf("system")
  const image = new SystemImage({
    entries: [{ name: "system", paths: ["/bin/system"], at: 0, ...system }],
    bytes: new SharedArrayBuffer(0),
    vouched: makeVouched(),
  })
  const written: Row[] = []
  let writes = 0
  const errors: unknown[] = []
  const book: Book = {
    read,
    write: (more) => {
      writes++
      written.push(...more)
      return write()
    },
  }
  const remembered = new Remembered(book, image, (error) => void errors.push(error), ended.signal)
  const { vouched } = image
  const numberOf = (text: string): Promise<number> => vouched.numberOf(bytesOf(text))
  /** The page names them one after the other. */
  const note = async (...texts: string[]): Promise<void> => {
    for (const contents of await Promise.all(texts.map(contentsOf))) remembered.note([contents])
    await Bun.sleep(1)
  }
  return { vouched, written, errors, note, numberOf, writes: () => writes }
}

test("programs of earlier pages are known, and those for another kernel are not", async () => {
  const rows = await Promise.all([
    rowOf("one", { day: 1 }),
    rowOf("other tool", { tool: WAFFLIFY_REVISION - 1 }),
    rowOf("other version", { version: PACK_VERSION + 1 }),
    rowOf("two"),
  ])
  const { numberOf, written } = await pageWith({ read: async () => rows })
  const names = ["one", "two", "other tool", "other version", "stranger"]
  // The one that a page has vouched for last comes first.
  expect(await Promise.all(names.map(numberOf))).toEqual([2, 1, NONE, NONE, NONE])
  // To know a program is no reason to write it down again.
  expect(written).toEqual([])
})
test("a row names a program by the hash of all its bytes, and nothing else in it helps", async () => {
  const { sha256 } = await rowOf("one")
  const rows = [await rowOf("two", { sha256 }), await rowOf("three", { size: 5, sha256 })]
  const { numberOf } = await pageWith({ read: async () => rows })
  expect(await Promise.all(["two", "three"].map(numberOf))).toEqual([NONE, NONE])
})
test("whatever else is in the database counts for nothing", async () => {
  const good = await rowOf("one")
  const { sha256 } = good
  const wrong = [
    null,
    "one",
    {},
    { ...good, sha256: sha256.slice(1) },
    { ...good, sha256: sha256.repeat(2) },
    { ...good, sha256: 1 },
    { ...good, size: "3" },
    { ...good, day: "1" },
  ]
  const { numberOf, vouched } = await pageWith({ read: async () => wrong.concat(good) })
  expect(await numberOf("one")).toBe(1)
  expect(vouched.count).toBe(1)
})
test("a program of the system keeps its own number", async () => {
  const { vouched, numberOf } = await pageWith({
    read: () => Promise.all([rowOf("system"), rowOf("one")]),
  })
  expect(await numberOf("one")).toBe(1)
  expect(vouched.count).toBe(1)
})
test("a page writes down what it vouches for, once a day", async () => {
  const rows = [await rowOf("today"), await rowOf("before", { day: TODAY - 1 })]
  const { note, written, writes } = await pageWith({ read: async () => rows })
  await note("today", "before", "new")
  await note("before", "new")
  expect(written).toEqual([await rowOf("before"), await rowOf("new")])
  // Each write opens the database.
  expect(writes()).toBe(1)
})
test("a program that was for another kernel is for this one from when a page vouches for it", async () => {
  const rows = [await rowOf("one", { tool: WAFFLIFY_REVISION - 1 })]
  const { note, written } = await pageWith({ read: async () => rows })
  await note("one")
  expect(written).toEqual([await rowOf("one")])
})
test("a database that answers late holds up nobody for long, and its rows count from then on", async () => {
  const late = Promise.withResolvers<readonly unknown[]>()
  const { vouched, note, numberOf, written } = await pageWith({ read: () => late.promise })
  await note("new")
  expect(vouched.isLooking).toBe(true)
  // It never answers here, and still the wait ends.
  expect(await numberOf("one")).toBe(NONE)
  expect([vouched.isLooking, vouched.count, written]).toEqual([false, 0, []])
  late.resolve([await rowOf("one")])
  while (written.length === 0) await Bun.sleep(1)
  expect(await numberOf("one")).toBe(1)
  expect(written).toEqual([await rowOf("new")])
})
test("without a database nothing is known or written, and nobody hears of it again", async () => {
  const { note, numberOf, written, errors } = await pageWith({
    read: () => Promise.reject(new DOMException("no database", "SecurityError")),
  })
  expect(await numberOf("one")).toBe(NONE)
  await note("one")
  expect([written, errors]).toEqual([[], []])
})
test("a system that ends in the meantime leaves no Worker waiting", async () => {
  const { vouched, numberOf } = await pageWith({ read: () => new Promise(() => {}) })
  const asked = numberOf("one")
  ended.abort()
  expect(vouched.isLooking).toBe(false)
  expect(await asked).toBe(NONE)
})
test("the page hears when nothing can be written, unless the site was cleared", async () => {
  const full = new DOMException("no room", "QuotaExceededError")
  const cleared = new DOMException("the connection is closing", "InvalidStateError")
  for (const [error, heard] of [
    [full, [full]],
    [cleared, []],
  ] as const) {
    const { note, errors } = await pageWith({ write: () => Promise.reject(error) })
    await note("one")
    expect(errors).toEqual(heard.slice())
  }
})
test("the rows that go are those that no page has vouched for longest", async () => {
  const rows = await Promise.all(
    Array.from({ length: MOST_ROWS + 2 }, (_, at) =>
      rowOf(`${at}`, { day: (at + 5) % (MOST_ROWS + 2) }),
    ),
  )
  expect(surplus(rows).map(({ day }) => day)).toEqual([1, 0])
  expect(surplus(rows.slice(2))).toEqual([])
})
test("when few numbers are left, the programs that a page has vouched for last get them", async () => {
  const late = Promise.withResolvers<readonly unknown[]>()
  const { vouched, numberOf } = await pageWith({ read: () => late.promise })
  while (vouched.count < FOREIGN - 3)
    vouched.add(new Int32Array(SOURCE_WORDS).fill(vouched.count), 1)
  late.resolve(await Promise.all([1, 3, 2].map((day) => rowOf(`day ${day}`, { day }))))
  while (vouched.isLooking) await Bun.sleep(1)
  expect(vouched.count).toBe(FOREIGN - 1)
  // The page's own programs come before all of them.
  expect(vouched.add(new Int32Array(SOURCE_WORDS).fill(FOREIGN), 1)).toBe(FOREIGN - 1)
  const numbers = await Promise.all([1, 2, 3].map((day) => numberOf(`day ${day}`)))
  expect(numbers).toEqual([NONE, NONE, FOREIGN - 2])
})
