/**
 * Whether each wait list of the Rust core has room in its row. The compiler checks that a list ends inside its row, but two fields
 * of a row may share a place there, so it accepts a list that runs into the next field.
 */
import { expect, test } from "bun:test"
import { join, relative } from "node:path"
import { RUST as LAYOUT } from "../../../tooling/kernel-tables.ts"

const CRATES = join(import.meta.dir, "../../../../../crates/kernel")
const TABLES = "ground/src/tables/"
const WORD_BYTES = 4

const COMMENT = /\/\/.*/g
/** An import under the same name. One with another name stays, and is found as a mention that nobody knows. */
const IMPORT = /\buse [^;]*?\bWaitList\b(?! as\b)[^;]*;/g
const REFERENCE = /&(?:'\w+ )?WaitList\b/g
const PARAMETER = /\b\w+: &WaitList(?=[,)])/g
const FIELD = /\b(\w+): WaitList = (\w+);/g
/** A field of any type, and the name of its place. */
const PLACED = /\b(\w+): (?:[^;=[]|\[[^\]]*\])+ = (\w+);/g
/** The end of a row. What comes behind it up to the next one is code. */
const ROW_END = /^\}/m
const MENTION = /^.*\bWaitList\b.*$/gm
/** Where the rows and the global words begin. What follows is about them up to the next of these. */
const NEXT_ROW = /\b(?=(?:row|globals)! \{)/
const ROW_HEAD = /^row! \{[^{]*?\b(\w+) at (\w+), (\w+::\w+), aligned \d+ \{/
const GLOBALS_HEAD = /^globals! \{/

/** All mentions in the crates that are no field of a row, no import and no reference that somebody passes on. */
const OTHER_MENTIONS = [
  "pub struct WaitList {",
  "const _: () = assert!(size_of::<WaitList>() == kernel::LIST_WORDS as usize * WORD as usize);",
  "unsafe impl Field for WaitList {}",
  // The lists for locks have no row around them, see the last test.
  "pub fn waiters_of(place: LockPlace) -> &'static WaitList {",
]
/** Where these lists begin, as `waiters_of` works it out. */
const LOCK_LISTS_AT =
  "feature::LOCK_WAIT_BASE as u32 * WORD + kernel::MOST_PROCS as u32 * lock_wait::WORDS;"

type Source = readonly [path: string, code: string]
interface WaitList {
  readonly name: string
  /** The module of `layout.rs` with the places of its row. */
  readonly places: string
  readonly place: string
  /** The number that says where the row ends. */
  readonly end: string
}

async function readSources(): Promise<readonly Source[]> {
  const paths = await Array.fromAsync(new Bun.Glob("*/src/**/*.rs").scan({ cwd: CRATES }))
  return Promise.all(
    paths.toSorted().map(async (path): Promise<Source> => {
      const text = await Bun.file(join(CRATES, path)).text()
      return [path, text.replace(COMMENT, "")]
    }),
  )
}
/** The numbers that Rust compiles with, as `module::NAME`. Those of a row are bytes. */
async function readLayout(): Promise<ReadonlyMap<string, number>> {
  const text = await Bun.file(LAYOUT).text()
  const modules = Array.from(text.matchAll(/^pub mod (\w+) \{\n([^}]*)\}/gm))
  return new Map(
    modules.flatMap(([, module, body = ""]) =>
      Array.from(body.matchAll(/const (\w+): [iu]32 = (-?\d+);/g), ([, name, value]) => {
        return [`${module}::${name}`, Number(value)] as const
      }),
    ),
  )
}
const sources = await readSources()
const layout = await readLayout()
function numberOf(name: string): number {
  const value = layout.get(name)
  if (value === undefined) throw new Error(`${relative(CRATES, LAYOUT)} has no ${name}`)
  return value
}
const LIST_BYTES = numberOf("kernel::LIST_WORDS") * WORD_BYTES

function rowOf(part: string): readonly [row: string, places: string, end: string] {
  if (GLOBALS_HEAD.test(part)) return ["globals", "global", "global::WORDS"]
  const [, row, places, end] = ROW_HEAD.exec(part) ?? []
  if (!row || !places || !end) throw new Error(`a wait list is in no known row: ${part}`)
  return [row, places, end]
}
function listsIn(part: string): readonly WaitList[] {
  const fields = Array.from(part.matchAll(FIELD))
  if (fields.length === 0) return []
  const [row, places, end] = rowOf(part)
  return fields.map(([, field, place]) => {
    return { name: `${row}.${field}`, places, place: `${places}::${place}`, end }
  })
}
const isTable = ([path]: Source): boolean => path.startsWith(TABLES)
const parts = sources.filter(isTable).flatMap(([, code]) => code.split(NEXT_ROW))
const lists = parts.flatMap(listsIn)

/** The fields of the rows that have a wait list, each with the name of its place. */
function placedIn(part: string): readonly (readonly [field: string, place: string])[] {
  if (listsIn(part).length === 0) return []
  const [row, places] = rowOf(part)
  const fields = part.slice(0, part.search(ROW_END)).matchAll(PLACED)
  return Array.from(fields, ([, field, place]) => [`${row}.${field}`, `${places}::${place}`])
}

/** How many bytes there are from the start of a list to the next field, or to the end of the row. */
function roomOf({ places, place, end }: WaitList): number {
  const start = numberOf(place)
  const others = Array.from(layout)
    .filter(([name, at]) => name.startsWith(`${places}::`) && name !== place && at >= start)
    .map(([, at]) => at)
  return Math.min(numberOf(end), ...others) - start
}
/** Only the tables make a reference to a list. Everybody else gets one and passes it on. A field elsewhere is not in `lists`, so it stays. */
function mentionsIn(source: Source): readonly string[] {
  const code = source[1].replace(IMPORT, "")
  const rest = isTable(source)
    ? code.replace(FIELD, "").replace(PARAMETER, "")
    : code.replace(REFERENCE, "")
  return Array.from(rest.matchAll(MENTION), ([line]) => line.trim())
}

test("each wait list of a row is known here", () => {
  expect(lists.length).toBeGreaterThan(0)
  expect(sources.flatMap(mentionsIn).toSorted()).toEqual(OTHER_MENTIONS.toSorted())
})

test("no wait list has the place of another field of its row", () => {
  const placed = parts.flatMap(placedIn)
  const withPlaceOf = lists.map((list) =>
    placed.filter(([, place]) => place === list.place).map(([field]) => field),
  )
  expect(withPlaceOf).toEqual(lists.map(({ name }) => [name]))
})

test("each wait list ends before the next field and the end of its row", () => {
  const short = lists.map((list) => [list.name, roomOf(list)] as const)
  expect(short.filter(([, bytes]) => bytes < LIST_BYTES)).toEqual([])
})

test("the wait lists for locks end before the next table", () => {
  const locks = sources.find(([path]) => path === `${TABLES}locks.rs`)
  expect(locks?.[1].replace(/\s+/g, " ")).toContain(`const LISTS: u32 = ${LOCK_LISTS_AT}`)
  const rows = numberOf("feature::LOCK_WAIT_BASE")
  const rowBytes = numberOf("kernel::MOST_PROCS") * numberOf("lock_wait::WORDS")
  const end = rows * WORD_BYTES + rowBytes + numberOf("feature::LOCK_LISTS") * LIST_BYTES
  const tables = Array.from(layout).filter(([name]) => /^feature::\w+_BASE$/.test(name))
  const next = Math.min(...tables.map(([, base]) => base).filter((base) => base > rows))
  expect(end).toBeLessThanOrEqual(next * WORD_BYTES)
})
