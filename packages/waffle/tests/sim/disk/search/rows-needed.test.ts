import { expect, test } from "bun:test"
import { LARGE, pathOf, ROWS, startName, TOP } from "./many-names-input.ts"
import { type FolderNode, Names, Place } from "./many-names-model.ts"
import { hasRows, type InUse } from "./rows-needed.ts"

const [SMALL, WITH] = ["/a", "/c"] as const
const unused: InUse = { kept: [], unsaved: [], mounted: undefined }

function namesWith(large: number, small = 0): Names {
  const names = new Names()
  for (const path of [SMALL, WITH, LARGE]) names.makeFolder(TOP, path.slice(1)).apply()
  for (let i = 0; i < large; i++) names.make(LARGE, startName(i)).apply()
  for (let i = 0; i < small; i++) names.make(SMALL, startName(i)).apply()
  return names
}
const at = (names: Names, path: string): FolderNode => names.folderAt(path).folder!
const look = (names: Names, folder: string) => names.nodeAt(folder, "b").expected

test("a new file needs one more row, regardless of the other names in its folder", () => {
  const names = namesWith(400)
  const files = Array.from(at(names, LARGE).names.values())
  // The top folder, the large one, and the open files.
  const room = ROWS - 3
  expect(hasRows(look(names, LARGE), unused)).toBe(true)
  const make = names.make(LARGE, "b")
  expect(hasRows(make, { ...unused, kept: files.slice(0, room - 1) })).toBe(true)
  expect(hasRows(make, { ...unused, kept: files.slice(0, room) })).toBe(false)
  expect(hasRows(make, { ...unused, unsaved: files.slice(0, room) })).toBe(false)
})
test("a link to an open file keeps the file once and both ways to it", () => {
  const names = namesWith(400)
  names.link(LARGE, "f0", SMALL, "link").apply()
  const kept = Array.from(at(names, LARGE).names.values()).slice(0, ROWS - 4)
  expect(hasRows(look(names, SMALL), { ...unused, kept })).toBe(true)
  expect(hasRows(look(names, WITH), { ...unused, kept })).toBe(false)
  names.remove(SMALL, "link").apply()
  expect(hasRows(look(names, WITH), { ...unused, kept })).toBe(true)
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
  const inUse = { ...unused, unsaved: Array.from(at(names, LARGE).names.values()) }
  expect(hasRows({ needs: [] }, inUse)).toBe(true)
  expect(hasRows({ needs: [], makesIn: Place.DISK }, inUse)).toBe(false)
})
