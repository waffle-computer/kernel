import { afterAll, expect, test } from "bun:test"
import { STATFS_BYTES } from "../../kernel/abi/room.ts"
import { Open } from "../../kernel/abi/wire.ts"
import { Making } from "../../kernel/core/making.ts"
import { Program } from "../kernel/compare/program.ts"
import { Access } from "../../kernel/tables/layout.ts"
import { FOLLOW } from "../../kernel/abi/file-calls.ts"
import { Head, PAGE } from "../../kernel/tables/store.ts"
import { NO_PROGRAM } from "../../kernel/worker/task/unfinished.ts"
import { SOURCE_WORDS, Errno as StoreErrno } from "../../kernel/tables/files.ts"
import { Core } from "../kernel/core/builds.ts"
import { OwnPage } from "../kernel/core/own-page.ts"
import { chooseForFile } from "../kernel/scene.ts"
import { AT_CWD, broken, makeWorld, type World } from "../kernel/world.ts"
import { sourceOf } from "./elsewhere.ts"

const core = await chooseForFile(afterAll)

const ROWS = 256
// The saved volume keeps half of each table. There are twice as many names as inodes.
const INODES = ROWS / 2
const SLOTS = ROWS
const MEMORY = "/open/d"
const FILE = MEMORY + "/file"
const LONG = MEMORY + "/" + "a".repeat(100)
const FULL = -StoreErrno.NOSPC
const Statfs = { FILES: 32, FREE_FILES: 40 } as const

function beside(): World {
  const world = makeWorld(true, 256, 32, ROWS)
  world.root.mount(MEMORY)
  world.root.put(FILE, new Uint8Array(0))
  counts(world, 2, 1)
  return world
}

function counts(world: World, inodes: number, slots: number): void {
  expect(world.store[Head.MEMORY_INODES]).toBe(inodes)
  expect(world.store[Head.MEMORY_SLOTS]).toBe(slots)
  expect(broken(world)).toEqual([])
}

function room(world: World, free: number, total = INODES, path = MEMORY): void {
  const program = new Program(world, false)
  expect(program.call("path_statfs", AT_CWD, FOLLOW, path, STATFS_BYTES)).toBe(0)
  const view = new DataView(program.memory.buffer, program.out)
  expect(view.getBigUint64(Statfs.FILES, true)).toBe(BigInt(total))
  expect(view.getBigUint64(Statfs.FREE_FILES, true)).toBe(BigInt(free))
}

test("statfs reports no file limit on disk or when memory has the tables to itself", () => {
  room(beside(), 0, 0, "/")
  const world = makeWorld(false, 256, 32, ROWS)
  world.root.mount(MEMORY)
  for (let i = 0; i < INODES; i++) world.root.put(MEMORY + "/" + i, new Uint8Array(0))
  counts(world, INODES + 1, INODES)
  room(world, 0, 0)
})

test("statfs counts the space returned by a replacement when both tables are full", () => {
  const world = beside()
  const { root } = world
  room(world, INODES - 2)
  // The target takes three slots. All the other names are short.
  root.put(LONG, new Uint8Array(0))
  for (let i = 3; i < INODES; i++) root.put(MEMORY + "/f" + i, new Uint8Array(0))
  counts(world, INODES, INODES + 1)
  room(world, 0)
  expect(world.by.mkdir(world.tasks[0]!, AT_CWD, MEMORY + "/more", 0o755)).toBe(FULL)
  for (let i = INODES + 1; i < SLOTS; i++)
    expect(root.link(MEMORY + "/f3", MEMORY + "/l" + i)).toBe(0)
  counts(world, INODES, SLOTS)
  expect(root.link(FILE, MEMORY + "/extra")).toBe(FULL)
  const ino = root.look(FILE).ino
  expect(root.rename(FILE, LONG)).toBe(0)
  expect(root.stat(FILE)).toBe(-StoreErrno.NOENT)
  expect(root.look(LONG).ino).toBe(ino)
  counts(world, INODES - 1, SLOTS - 1)
  room(world, 1)
  expect(root.link(LONG, FILE)).toBe(0)
  counts(world, INODES - 1, SLOTS)
  room(world, 0)
  expect(root.unlink(FILE)).toBe(0)
  room(world, 1)
  root.put(FILE, new Uint8Array(0))
  counts(world, INODES, SLOTS)
  room(world, 0)
})

test("a pending file needs a slot beyond its name and gives it back on truncation", () => {
  const world = beside()
  const { root, by, tasks, at, store: w } = world
  const path = MEMORY + "/pending"
  const source = new Int32Array(SOURCE_WORDS).fill(7)
  const create = () =>
    world.tryMaking({ kind: Making.LATER, path, mode: 0o644, source, size: PAGE })
  for (let i = 2; i < SLOTS; i++) expect(root.link(FILE, MEMORY + "/" + i)).toBe(0)
  counts(world, 2, SLOTS - 1)
  room(world, 1)
  expect(create()).toBe(FULL)
  expect(root.stat(path)).toBe(-StoreErrno.NOENT)
  counts(world, 2, SLOTS - 1)
  expect(root.unlink(MEMORY + "/2")).toBe(0)
  expect(create()).toBe(0)
  const row = world.rowOf(path)
  expect(sourceOf({ at, w }, row)).toEqual(source)
  expect(root.look(path).size).toBe(PAGE)
  counts(world, 3, SLOTS)
  room(world, 0)
  expect(root.link(FILE, MEMORY + "/2")).toBe(FULL)
  const task = tasks[0]!
  const fd = by.open(task, AT_CWD, path, true, Open.TRUNC | Open.WRITE_INTENT, Access.Write, 0, 0)
  expect(fd).toBeGreaterThanOrEqual(0)
  expect(by.close(task, fd)).toBe(0)
  expect(root.look(path).size).toBe(0)
  expect(sourceOf({ at, w }, row)).toBeUndefined()
  counts(world, 3, SLOTS - 1)
  room(world, 1)
  expect(root.link(FILE, MEMORY + "/2")).toBe(0)
  counts(world, 3, SLOTS)
})

test.skipIf(core === Core.TYPESCRIPT)(
  "an empty fill returns just the source slot for the next image",
  () => {
    const world = beside()
    const { root, at, store: w } = world
    const path = MEMORY + "/image"
    const source = new Int32Array(SOURCE_WORDS).fill(12)
    const install = (size: number) =>
      world.tryMaking({ kind: Making.LATER, path, mode: 0o755, source, size, isOfImage: true })
    expect(install(0)).toBe(0)
    const row = world.rowOf(path)
    expect(sourceOf({ at, w }, row)).toEqual(source)
    for (let i = 3; i < SLOTS; i++) expect(root.link(FILE, MEMORY + "/" + i)).toBe(0)
    counts(world, 3, SLOTS)
    const { rust } = new OwnPage(world)
    // Files on a mounted volume have negative identities in a fill request.
    const filling = { row, file: -root.look(path).ino, program: NO_PROGRAM, first: 0 }
    expect(rust.fill(filling, { bytes: new Uint8Array(0), source })).toBe(0)
    rust.over()
    expect(sourceOf({ at, w }, row)).toBeUndefined()
    counts(world, 3, SLOTS - 1)
    expect(root.link(FILE, MEMORY + "/last")).toBe(0)
    counts(world, 3, SLOTS)
    expect(install(PAGE)).toBe(FULL)
    expect(root.look(path).size).toBe(0)
    expect(sourceOf({ at, w }, row)).toBeUndefined()
    counts(world, 3, SLOTS)
    expect(root.unlink(MEMORY + "/last")).toBe(0)
    expect(install(PAGE)).toBe(0)
    expect(root.look(path).size).toBe(PAGE)
    expect(sourceOf({ at, w }, row)).toEqual(source)
    counts(world, 3, SLOTS)
  },
)
