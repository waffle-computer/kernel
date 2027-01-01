import { expect, test } from "bun:test"
import { LARGE, pathOf, ROWS, startName, TOP } from "./many-names-input.ts"
import { type FolderNode, Names, Place } from "./many-names-model.ts"
import { hasRows, type InUse } from "./rows-needed.ts"

const [SMALL, WITH] = ["/a", "/c"] as const
/** The top folder, and the names of the three in it. */
const FIXED = 4
const free = ROWS - 1 - FIXED
const unused: InUse = { kept: [], whole: [], mounted: undefined }

function namesWith(large: number, small = 0): Names {
  const names = new Names()
  for (const path of [SMALL, WITH, LARGE]) names.makeFolder(TOP, path.slice(1)).apply()
  for (let i = 0; i < large; i++) names.make(LARGE, startName(i)).apply()
  for (let i = 0; i < small; i++) names.make(SMALL, startName(i)).apply()
  return names
}
const at = (names: Names, path: string): FolderNode => names.folderAt(path).folder!
const look = (names: Names, folder: string) => names.nodeAt(folder, "b").expected

test("a folder fits when there is a row for each of its names", () => {
  expect(hasRows(look(namesWith(free), LARGE), unused)).toBe(true)
  expect(hasRows(look(namesWith(free + 1), LARGE), unused)).toBe(false)
})
test("a new file needs one more", () => {
  expect(hasRows(namesWith(free - 1).make(LARGE, "b"), unused)).toBe(true)
  expect(hasRows(namesWith(free).make(LARGE, "b"), unused)).toBe(false)
  const names = namesWith(free)
  expect(hasRows(names.link(LARGE, "f0", LARGE, "b"), unused)).toBe(true)
})
test("whoever has a folder open keeps the names above it, and not its own", () => {
  const names = namesWith(90)
  expect(hasRows(look(names, SMALL), { ...unused, kept: [at(names, LARGE)] })).toBe(true)
  expect(hasRows(look(names, SMALL), { ...unused, whole: [at(names, LARGE)] })).toBe(false)
})
test("whoever has a file open keeps all names beside it", () => {
  const names = namesWith(free - 4, 5)
  const inLarge = names.nodeAt(LARGE, startName(0)).node!
  expect(hasRows(look(names, SMALL), { ...unused, kept: [inLarge] })).toBe(false)
  expect(hasRows(look(names, WITH), { ...unused, kept: [inLarge] })).toBe(true)
})
test("an open file without a name has a row, and keeps no folder", () => {
  const names = namesWith(free)
  const { node } = names.nodeAt(SMALL, "b")
  expect(node).toBeUndefined()
  names.make(SMALL, "b").apply()
  const nameless = names.nodeAt(SMALL, "b").node!
  names.remove(SMALL, "b").apply()
  expect(hasRows(look(names, LARGE), { ...unused, kept: [nameless] })).toBe(false)
  expect(hasRows(look(names, WITH), { ...unused, kept: [nameless] })).toBe(true)
})
test("files that are on no disk have half of the rows", () => {
  const names = namesWith(0)
  names.mount(WITH).apply()
  const mounted = at(names, WITH)
  expect(mounted.place).toBe(Place.MEMORY)
  const use = { ...unused, mounted }
  for (let i = 1; i < ROWS / 2; i++) {
    const made = names.make(WITH, startName(i))
    expect({ i, fits: hasRows(made, use) }).toEqual({ i, fits: true })
    made.apply()
  }
  expect(hasRows(names.make(WITH, "b"), use)).toBe(false)
  expect(hasRows(look(names, pathOf(TOP, "a")), use)).toBe(true)
})
test("a call that needs no names misses no row, whatever others have", () => {
  const names = namesWith(90)
  const inUse = { ...unused, whole: [at(names, LARGE)] }
  expect(hasRows({ needs: [] }, inUse)).toBe(true)
  expect(hasRows({ needs: [], makesIn: Place.DISK }, inUse)).toBe(false)
})
