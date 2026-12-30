import { afterAll, expect, onTestFinished, test } from "bun:test"
import { MemoryFile } from "../../store/memory-file.ts"
import { pageAt } from "../audit/map.ts"
import { InodeField, PAGE, PAGE_WORDS } from "../../../kernel/tables/store.ts"
import { treeOf, timesIn, unlike } from "../core/whole-tree.ts"
import { NearDisk } from "../late/near-disk.ts"
import { chooseForFile } from "../scene.ts"
import { LONG, makeWorld, worldOn } from "../world.ts"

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

test("a cold tree loads directory entries and indirect pages from the saved volume", () => {
  let near!: NearDisk
  const world = worldOn((memory, at) => {
    near = new NearDisk(memory, at, false, new MemoryFile())
    onTestFinished(() => near.end())
  })
  const path = `/open/d/${LONG}`
  const bytes = new Uint8Array(8 * PAGE + 1).fill(3)
  bytes[8 * PAGE] = 7
  world.root.put(path, bytes)
  near.forget()
  const { loader } = near.disk
  const names: number[] = []
  const pages: number[] = []
  const tree = treeOf(world, new Map(), {
    names(directory) {
      names.push(directory)
      return loader.names(directory)
    },
    load(row, first, count) {
      pages.push(first)
      return loader.load(row, first, count)
    },
  })
  expect(names.length).toBeGreaterThan(0)
  expect(pages).toContain(8)
  expect(tree.find((line) => line.startsWith(`${path}: `))).toEndWith(`, ${Bun.hash(bytes)}`)
})
