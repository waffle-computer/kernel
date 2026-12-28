import { afterAll, expect, test } from "bun:test"
import {
  check,
  DISK_OWNER,
  freePage,
  Head,
  InodeField,
  PageField,
  PageState,
} from "../kernel/core.ts"
import { chooseForFile } from "../kernel/scene.ts"
import { makeWorld, OTHER, takesPages } from "../kernel/world.ts"

await chooseForFile(afterAll)

const { HELD, FROZEN, DROPPED, DIRTY } = PageState
const DISK_LIST = Head.HELD + DISK_OWNER
const OTHER_LIST = Head.HELD + OTHER

/** One page on the disk Worker's list, with no file. */
function taken() {
  const world = makeWorld()
  takesPages(world, DISK_OWNER, 1)
  const page = world.store[DISK_LIST]!
  const row = world.at.pageTable + page * PageField.WORDS
  return { store: world.store, files: world.files, page, row }
}

test("only held pages and dropped copies can be on the disk list without a file", () => {
  const { store, files, row } = taken()
  for (const state of [HELD, FROZEN | DROPPED]) {
    store[row + PageField.STATE] = state
    expect(check(files)).toEqual([])
  }
  for (const state of [0, DROPPED, FROZEN, HELD | FROZEN, HELD | DROPPED, HELD | FROZEN | DROPPED]) {
    store[row + PageField.STATE] = state
    expect(check(files), `state ${state}`).not.toEqual([])
  }
})

test("only a frozen copy can be on the disk list and in its file", () => {
  const world = makeWorld()
  const { root, store, files, at } = world
  root.mount("/open/d")
  const path = "/open/d/file"
  root.put(path, Uint8Array.of(1))
  const page = store[at.inode + world.rowOf(path) * InodeField.WORDS + InodeField.DIRECT]!
  const row = at.pageTable + page * PageField.WORDS
  store[DISK_LIST] = page
  store[row + PageField.STATE] = FROZEN
  expect(check(files)).toEqual([])
  for (const state of [0, HELD, DROPPED, HELD | FROZEN, FROZEN | DROPPED]) {
    store[row + PageField.STATE] = state
    expect(check(files), `state ${state}`).not.toEqual([])
  }
})

test("a frozen copy cannot be on another Worker's list, on two lists or free", () => {
  const { store, files, page, row } = taken()
  store[row + PageField.STATE] = FROZEN | DROPPED
  store[OTHER_LIST] = page
  expect(check(files)).toContain(`page ${page} is taken twice`)
  store[DISK_LIST] = 0
  expect(check(files)).toContain(`page ${page} is taken, and not marked`)
  store[OTHER_LIST] = 0
  store[DISK_LIST] = page
  freePage(store, row, page)
  store[row + PageField.STATE] = FROZEN | DROPPED
  expect(check(files)).not.toEqual([])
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
