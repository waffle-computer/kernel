/** A saved volume must still load and evict names when the in-memory mounts have used their whole share. */
import { afterAll, expect, test } from "bun:test"
import { Making } from "../../kernel/core/making.ts"
import { checkDisk } from "../kernel/audit/disk.ts"
import { check } from "../kernel/audit/store.ts"
import { FIRST_VOLUME, Head, MountField, PAGE } from "../../kernel/tables/store.ts"
import { mountRow } from "../../kernel/tables/mounts.ts"
import { newStat, OpenFlag, Errno as StoreErrno } from "../../kernel/tables/files.ts"
import { RustCore, Volumes } from "../kernel/core.ts"
import { Core } from "../kernel/core/builds.ts"
import { unmount } from "../kernel/core/volume-calls.ts"
import { chooseForFile } from "../kernel/scene.ts"
import { newWorker, OTHER } from "../kernel/world.ts"
import { expectRemoved, expectSync, putPages } from "./disk/checked.ts"
import { MemoryFile } from "./memory-file.ts"
import { mounted } from "./mounted.ts"
import type { Programs } from "./programs.ts"

const selected = await chooseForFile(afterAll)
const SIZES = { inodes: 256, pages: 256 }
const INODES = SIZES.inodes / 2
const SLOTS = SIZES.inodes
const MAX_PAGES = 2 ** 31 - 1
const LONG = "a".repeat(100)
const FULL = -StoreErrno.NOSPC
const mount = (store: Programs, path: string) =>
  store.make({ kind: Making.MOUNT, path, mode: 0o755, pages: SIZES.pages })

function counts(store: Programs, inodes: number, slots: number) {
  expect(store.w[Head.MEMORY_INODES]).toBe(inodes)
  expect(store.w[Head.MEMORY_SLOTS]).toBe(slots)
  expect(check(store)).toEqual([])
}

function create(store: Programs, path: string) {
  const fd = store.open(path, OpenFlag.CREAT | OpenFlag.WRITE | OpenFlag.EXCL, 0o644)
  if (fd < 0) return fd
  expect(fd).toBeGreaterThan(0)
  expect(store.close(fd)).toBe(0)
  return 0
}

function release(store: Programs, path: string) {
  const { kernel, files } = newWorker(store.memory, store.at, OTHER, [])
  if (selected === Core.TYPESCRIPT) return new Volumes(files).unmount(path)
  if (!(kernel.core instanceof RustCore)) throw new Error("missing Rust core")
  return unmount(kernel.core, path)
}

test.each([2 ** 31, 2 ** 40, Number.MAX_SAFE_INTEGER])(
  "an oversized budget of %p pages still permits a write",
  (memoryPages) => {
    const { store } = mounted(new MemoryFile(), { ...SIZES, memoryPages })
    expect(store.w[mountRow(FIRST_VOLUME) + MountField.LIMIT]).toBe(MAX_PAGES)
    expect(store.mkdir("/m", 0o755)).toBe(0)
    expect(mount(store, "/m")).toBe(0)
    putPages(store, "/m/page", 7)
    expect(store.w[mountRow(FIRST_VOLUME) + MountField.PAGES]).toBe(1)
    counts(store, 2, 1)
  },
)

test("a file on another mount and a third mount share the same inode limit", () => {
  const { store } = mounted(new MemoryFile(), SIZES)
  for (const dir of ["/m", "/n", "/o"]) expect(store.mkdir(dir, 0o755)).toBe(0)
  expect(mount(store, "/m")).toBe(0)
  expect(mount(store, "/n")).toBe(0)
  for (let i = 2; i < INODES; i++) expect(create(store, "/m/" + i)).toBe(0)
  counts(store, INODES, INODES - 2)
  expect(create(store, "/n/file")).toBe(FULL)
  expect(store.stat("/n/file", false, newStat())).toBe(-StoreErrno.NOENT)
  expect(mount(store, "/o")).toBe(FULL)
  counts(store, INODES, INODES - 2)
  expect(release(store, "/m")).toBe(0)
  counts(store, 1, 0)
  expect(mount(store, "/o")).toBe(0)
  expect(create(store, "/n/file")).toBe(0)
  counts(store, 3, 1)
})

test("an unlinked file keeps its inode until the last close", () => {
  const { store } = mounted(new MemoryFile(), SIZES)
  expect(store.mkdir("/m", 0o755)).toBe(0)
  expect(mount(store, "/m")).toBe(0)
  putPages(store, "/m/open", 9)
  const fd = store.open("/m/open", OpenFlag.READ, 0)
  expect(fd).toBeGreaterThan(0)
  counts(store, 2, 1)
  expectRemoved(store, "/m/open")
  counts(store, 2, 0)
  const page = new Uint8Array(PAGE)
  expect(store.read(fd, page, 0)).toBe(PAGE)
  expect(page.every((byte) => byte === 9)).toBe(true)
  expect(store.close(fd)).toBe(0)
  counts(store, 1, 0)
})

const ways = {
  files: (store: Programs, path: string) => create(store, path),
  directories: (store: Programs, path: string) => store.mkdir(path, 0o755),
  names: (store: Programs, path: string) => store.link("/m/file", path),
  longNames: (store: Programs, path: string) => store.link("/m/file", path + LONG),
  symlinks: (store: Programs, path: string) => store.symlink(LONG, path),
}

const EXPENSIVE = (SLOTS - 1) / 3
const shapes = [
  [ways.files, INODES - 2, INODES, INODES - 1],
  [ways.directories, INODES - 2, INODES, INODES - 1],
  [ways.names, SLOTS - 1, 2, SLOTS],
  [ways.longNames, EXPENSIVE, 2, SLOTS],
  [ways.symlinks, EXPENSIVE, EXPENSIVE + 2, SLOTS],
] as const

function cycle(store: Programs) {
  const folders = 20
  const path = (i: number) => `/saved${i % folders}/${i}`
  for (let i = 0; i < folders; i++) expect(store.mkdir("/saved" + i, 0o755)).toBe(0)
  for (let i = 0; i < SIZES.inodes; i++) {
    expect(create(store, path(i))).toBe(0)
    if ((i + 1) % folders === 0) expectSync(store)
  }
  expectSync(store)
  const evicted = store.w[Head.NAMES_OUT]!
  for (let i = 0; i < SIZES.inodes; i++) {
    const stat = newStat()
    expect(store.stat(path(i), false, stat)).toBe(0)
    expect(stat.ino).toBeGreaterThan(0)
  }
  expect(store.w[Head.NAMES_OUT]).toBeGreaterThan(evicted)
}

for (const [add, fits, inodes, slots] of shapes)
  test(`saved names cycle while memory is full of ${add.name}`, () => {
    const { store, disk } = mounted(new MemoryFile(), SIZES)
    expect(store.mkdir("/m", 0o755)).toBe(0)
    expect(mount(store, "/m")).toBe(0)
    expect(create(store, "/m/file")).toBe(0)
    for (let i = 0; i < fits; i++) expect(add(store, "/m/" + i)).toBe(0)
    expect(add(store, "/m/extra")).toBe(FULL)
    counts(store, inodes, slots)
    cycle(store)
    counts(store, inodes, slots)
    expect(checkDisk(store, disk)).toEqual([])
    expectRemoved(store, "/m/file")
    expect(create(store, "/m/other")).toBe(0)
    expect(release(store, "/m")).toBe(0)
    counts(store, 0, 0)
  })
