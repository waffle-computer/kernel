/** Whether each list of who waits has room in its row. One that is too long changes the next rows. */
import { expect, test } from "bun:test"
import { KernelRows, ModuleRows } from "../core.ts"
import { Y as TerminalRow } from "../../../kernel/tables/terminal.ts"

const { LIST_WORDS } = KernelRows
/** A cache line, in words. */
const LINE_WORDS = 16
/** The name of a field with a list says so. `NoChildWait` is a flag. */
const IS_LIST = /(?<!^NoChild)Wait$|^Want(Reader|Writer)$/

type Row = readonly [name: string, fields: Readonly<Record<string, unknown>>]
const isRow = (row: readonly [string, unknown]): row is Row =>
  typeof row[1] === "object" && row[1] !== null
const named: readonly (readonly [string, unknown])[] = Object.entries({
  ...KernelRows,
  ...ModuleRows,
  TerminalRow,
})
const rows: readonly Row[] = named.filter(isRow)
const placesIn = (fields: Row[1]): number[] =>
  Object.values(fields).filter((place) => typeof place === "number")

/** The lists of a row, and for each how many words there are up to the next field or the end. */
function listsOf([row, fields]: Row): (readonly [string, number])[] {
  const places = placesIn(fields)
  return Object.entries(fields).flatMap(([name, place]) => {
    if (typeof place !== "number" || !IS_LIST.test(name)) return []
    const next = Math.min(...places.filter((other) => other > place))
    return [[`${row}.${name}`, next - place] as const]
  })
}

test("each list of who waits ends before the next field and the next row", () => {
  const lists = rows.flatMap(listsOf)
  expect(lists.length).toBeGreaterThan(0)
  expect(lists.filter(([, words]) => words < LIST_WORDS)).toEqual([])
})

test("the row of a process has its cache lines for itself, and one for its wake word", () => {
  const { P, PROC_BASE } = KernelRows
  const places = [PROC_BASE, P.WORDS, P.Wake, P.Fds]
  expect(places.filter((place) => place % LINE_WORDS !== 0)).toEqual([])
})

test("the doubles of a timer stand at even words in each row", () => {
  const { Timer, TIMER_BASE } = ModuleRows
  const places = [TIMER_BASE, Timer.WORDS, Timer.Due, Timer.Period]
  expect(places.filter((place) => place % 2 !== 0)).toEqual([])
})
