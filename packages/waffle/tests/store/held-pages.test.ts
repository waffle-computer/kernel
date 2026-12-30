import { afterAll, expect, test } from "bun:test"
import { check } from "../kernel/audit/store.ts"
import { DISK_OWNER } from "../../kernel/tables/layout.ts"
import { Head, InodeField, PageField, PageState } from "../../kernel/tables/store.ts"
import { chooseForFile } from "../kernel/scene.ts"
import { makeWorld, OTHER, takesPages, type World } from "../kernel/world.ts"

await chooseForFile(afterAll)

const { HELD, FROZEN, DROPPED, DIRTY } = PageState
const DISK_LIST = Head.HELD + DISK_OWNER
const OTHER_LIST = Head.HELD + OTHER

/** Try every combination of the four flags, keeping the rest of the tables fixed. */
function accepted({ files, store }: World, row: number): number[] {
  const states = [0, HELD, FROZEN, HELD | FROZEN].flatMap((flags) => [
    flags,
    flags | DIRTY,
    flags | DROPPED,
    flags | DIRTY | DROPPED,
  ])
  return states.filter((state) => {
    store[row + PageField.STATE] = state
    return check(files).length === 0
  })
}

/** One page on the disk Worker's list, with no file. */
function taken() {
  const world = makeWorld()
  takesPages(world, DISK_OWNER, 1)
  const page = world.store[DISK_LIST]!
  const row = world.at.pageTable + page * PageField.WORDS
  return { world, page, row }
}

test("only held pages and dropped copies can be on the disk list without a file", () => {
  const { world, row } = taken()
  expect(accepted(world, row)).toEqual([HELD, FROZEN | DROPPED])
})

test("only a frozen copy can be on the disk list and in its file", () => {
  const world = makeWorld()
  const { root, store, at } = world
  root.mount("/open/d")
  const path = "/open/d/file"
  root.put(path, Uint8Array.of(1))
  const page = store[at.inode + world.rowOf(path) * InodeField.WORDS + InodeField.DIRECT]!
  const row = at.pageTable + page * PageField.WORDS
  store[DISK_LIST] = page
  expect(accepted(world, row)).toEqual([FROZEN])
})

test("a frozen copy cannot be on another Worker's list, on two lists or free", () => {
  const { world, page, row } = taken()
  const { store, files } = world
  store[row + PageField.STATE] = FROZEN | DROPPED
  store[OTHER_LIST] = page
  expect(check(files)).toContain(`page ${page} is taken twice`)
  store[DISK_LIST] = 0
  expect(check(files)).toContain(`page ${page} is taken, and not marked`)
  store[OTHER_LIST] = 0
  store[DISK_LIST] = page
  // Introduce a second reference on the free list without changing the frozen copy.
  store[row + PageField.NEXT] = store[Head.PAGE_FREE]!
  store[Head.PAGE_FREE] = page
  store[Head.PAGES_LEFT]!++
  expect(check(files)).toContain(`page ${page} is set aside and free`)
})

test("the disk list cannot loop through a copy or lead outside the table", () => {
  const { world, page, row } = taken()
  const { store, files, at } = world
  store[row + PageField.STATE] = FROZEN | DROPPED
  store[row + PageField.AGAIN] = page
  expect(check(files)).toContain(`page ${page} is taken twice`)
  store[row + PageField.AGAIN] = at.pages
  expect(check(files)).toContain(`invalid page ${at.pages} on a Worker's list`)
})

test("a page held for a write still needs its Worker and may still be dirty", () => {
  const world = makeWorld(true)
  const { root, store, files, at } = world
  root.put("/new", Uint8Array.of(1))
  expect(root.unlink("/new")).toBe(0)
  takesPages(world, OTHER, 1)
  const page = store[OTHER_LIST]!
  const state = at.pageTable + page * PageField.WORDS + PageField.STATE
  expect(store[state]).toBe(HELD | DIRTY)
  expect(check(files)).toEqual([])
  store[OTHER_LIST] = 0
  expect(check(files)).toContain(`page ${page} is marked, and nobody has taken it`)
})
