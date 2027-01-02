import { expect, test } from "bun:test"
import { FILLED, TOP } from "./many-names-input.ts"
import { Listing, Names } from "./many-names-model.ts"

const PART = 3

test("the story of a volume says which names lead to the same file", () => {
  const linked = (ofFirst: string, ofSecond: string): string => {
    const names = new Names()
    names.make(TOP, "f0").apply()
    names.make(TOP, "f1").apply()
    names.link(TOP, "f0", TOP, ofFirst).apply()
    names.link(TOP, "f1", TOP, ofSecond).apply()
    return names.story
  }
  expect(linked("new0", "new1")).toBe(linked("new0", "new1"))
  expect(linked("new0", "new1")).not.toBe(linked("new1", "new0"))
})

test("the story of a volume says in which order the names of a folder came", () => {
  const names = new Names()
  for (const name of ["f0", "f1"]) names.make(TOP, name).apply()
  const before = names.copy()
  names.rename(TOP, "f0", TOP, "new0").apply()
  names.rename(TOP, "new0", TOP, "f0").apply()
  expect(names.story).not.toBe(before.story)
  expect(names.copy().story).toBe(names.story)
})

test("a listing goes on with the names that are there when somebody asks", () => {
  const names = new Names()
  names.makeFolder(TOP, "a").apply()
  const make = (name: string): void => names.make(FILLED, name).apply()
  for (const name of ["f0", "f1", "f2", "f3"]) make(name)
  const listing = new Listing(names.folderAt(FILLED).folder!)
  // The folder itself and the one above it come first.
  expect(listing.goOn(PART)).toEqual(["f0"])
  expect(listing.hasChanged).toBe(false)
  names.remove(FILLED, "f0").apply()
  names.remove(FILLED, "f2").apply()
  make("new0")
  // It comes again behind all others, and who has heard of it hears of it twice.
  make("f0")
  expect(listing.hasChanged).toBe(true)
  expect(listing.goOn(PART)).toEqual(["f1", "f3", "new0"])
  expect(listing.goOn(PART)).toEqual(["f0"])
  expect(listing.goOn(PART)).toEqual([])
})
