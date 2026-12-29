import { afterAll, expect, test } from "bun:test"
import { pageAt } from "../audit/map.ts"
import { InodeField, PAGE, PAGE_WORDS } from "../core.ts"
import { treeOf, timesIn, unlike } from "../core/whole-tree.ts"
import { chooseForFile } from "../scene.ts"
import { LONG, makeWorld } from "../world.ts"

await chooseForFile(afterAll)

test("a tree sees a changed byte on an indirect page, even when no file time has changed", () => {
  const world = makeWorld()
  const { root, at, store } = world
  const path = "/open/mapped"
  const bytes = new Uint8Array(PAGE * 8 + 1).fill(3)
  root.put(path, bytes)
  const old = timesIn(world)
  const before = treeOf(world, old)
  expect(before.find((line) => line.startsWith(`${path}: `))).toEndWith(`, ${Bun.hash(bytes)}`)
  const row = at.inode + world.rowOf(path) * InodeField.WORDS
  const page = pageAt(world.files, row, 8)!
  expect(page).toBeGreaterThan(0)
  store[at.page + page * PAGE_WORDS] = 7
  const after = treeOf(world, old)
  expect(unlike(before, after)).toHaveLength(2)
  const contents = root.read(path)
  expect(contents.at(-1)).toBe(7)
  expect(after.find((line) => line.startsWith(`${path}: `))).toEndWith(`, ${Bun.hash(contents)}`)
})

test("a tree reports a long link in a mounted directory and hides the old names", () => {
  const world = makeWorld()
  const { root } = world
  root.mkdir("/place")
  root.put("/place/old", Uint8Array.of(1))
  root.mount("/place")
  root.symlink(LONG, `/place/${LONG}`)
  const tree = treeOf(world, timesIn(world))
  expect(tree.some((line) => line.startsWith("/place/old: "))).toBe(false)
  expect(tree.find((line) => line.startsWith(`/place/${LONG}: `))).toEndWith(` -> ${LONG}`)
})
