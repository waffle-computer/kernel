import { afterAll, expect, spyOn, test } from "bun:test"
import { Head, OpenFlag, PAGE, StoreErrno } from "../../kernel/core.ts"
import type { SharedDisk } from "../../../store/disk/disk.ts"
import { SEGMENT_BLOCKS } from "../../../store/disk/space.ts"
import { MemoryFile } from "../memory-file.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import { mounted } from "../mounted.ts"
import type { Programs } from "../programs.ts"

await chooseForFile(afterAll)

/** Contents of four segments fit into memory, so one save can take much more than what is always kept free beside them. */
const SIZES = { inodes: 256, pages: 1024 }
const FILES = 60
const FILE_PAGES = 64
/** The most that is changed between two saves. Programs keep some pages of memory free. */
const MOST = 800
const LARGE_PAGES = 20_000
/** So many names, each as long as a name can almost be, in so many directories. All names of one have to fit into memory. */
const DIRECTORIES = 40
const NAMES_IN_EACH = 250
/** Only a limit for a test that hangs. */
const HANG_MS = 60_000

/** Numbers below `end`, the same in every run. */
function randomFrom(seed: number): (end: number) => number {
  let state = seed
  return (end) => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0
    return (state >>> 8) % end
  }
}
/** A volume, and what every page of its files should hold. */
class Files {
  readonly file = new MemoryFile()
  readonly disk: SharedDisk
  readonly store: Programs
  private readonly pages = new Uint8Array(FILES * FILE_PAGES)
  private readonly random: (end: number) => number
  constructor(seed: number) {
    const { store, disk } = mounted(this.file, SIZES)
    this.store = store
    this.disk = disk
    this.random = randomFrom(seed)
  }
  write(page: number): void {
    const value = 1 + this.random(255)
    const path = `/${Math.floor(page / FILE_PAGES)}`
    const h = this.store.open(path, OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
    expect(h).toBeGreaterThan(0)
    const at = (page % FILE_PAGES) * PAGE
    if (this.store.write(h, new Uint8Array(PAGE).fill(value), at) !== PAGE)
      throw new Error(`page ${page} was not taken`)
    expect(this.store.close(h)).toBe(0)
    this.pages[page] = value
  }
  /** Change pages all over the files, so that what they leave free on the disk lies in pieces. */
  change(count: number): void {
    for (let i = 0; i < count; i++) this.write(this.random(this.pages.length))
  }
  save(): void {
    this.disk.save()
    while (this.disk.step());
  }
  saveUntilTight(count: number): void {
    for (let i = 0; !this.disk.isTight; i++) {
      if (i > 500) throw new Error("the file is always large enough")
      this.change(count)
      this.save()
    }
  }
  /** What a new page finds after a crash that loses everything that was not flushed. */
  checkSaved(): void {
    const { store } = mounted(
      this.file.crashed(() => false),
      SIZES,
    )
    const found = new Uint8Array(this.pages.length)
    const into = new Uint8Array(PAGE)
    for (let page = 0; page < found.length; page++) {
      const h = store.open(`/${Math.floor(page / FILE_PAGES)}`, OpenFlag.READ, 0)
      if (h === -StoreErrno.NOENT) continue
      expect(h).toBeGreaterThan(0)
      into.fill(0)
      const count = store.read(h, into, (page % FILE_PAGES) * PAGE)
      expect(store.close(h)).toBe(0)
      if (count === 0) continue
      expect(count).toBe(PAGE)
      found[page] = into[0]!
      expect(into.every((byte) => byte === into[0])).toBe(true)
    }
    expect(found).toEqual(this.pages)
  }
}
/** What the disk Worker does before each turn. */
function growIfTight(disk: SharedDisk): void {
  if (disk.isTight) disk.growAhead()
}

test(
  "a save finds the file large enough, whatever has changed since it last grew",
  () => {
    const files = new Files(1)
    const { file, disk } = files
    expect(disk.isTight).toBe(false)
    let grown = 0
    for (let round = 0; round < 160; round++) {
      // Mostly small ones, so that some large ones find the file just large enough.
      files.change(round % 4 === 0 ? MOST : 1 + (round % 50))
      const before = file.getSize()
      growIfTight(disk)
      const size = file.getSize()
      if (size > before) grown++
      disk.save()
      expect(file.getSize()).toBeLessThanOrEqual(size)
      while (disk.step());
    }
    expect(grown).toBeGreaterThan(3)
    files.checkSaved()
  },
  HANG_MS,
)

test("the last save does not make the file grow, however much it has to write", () => {
  const files = new Files(2)
  const { file, disk } = files
  // The page is busy from now on, and nothing lets the file grow.
  files.saveUntilTight(20)
  files.change(MOST)
  const size = file.getSize()
  disk.save(false, true)
  expect(file.getSize()).toBe(size)
  expect(disk.refusal).toBe(0)
  files.checkSaved()
})

test("the first save after the file is back makes it grow for all that programs could add", () => {
  const files = new Files(2)
  const { file, disk, store } = files
  files.saveUntilTight(20)
  files.change(MOST)
  const size = file.getSize()
  disk.save(false, true)
  expect(store.w[Head.FULL]).toBe(StoreErrno.NOSPC)
  disk.save()
  expect(store.w[Head.FULL]).toBe(0)
  expect(file.getSize()).toBeGreaterThan(size)
  expect(disk.space.hasRoom(SIZES.pages)).toBe(true)
})

test("the last save takes single free blocks before it makes the file grow", () => {
  const files = new Files(3)
  const { file, disk } = files
  const pages = FILES * FILE_PAGES
  for (let page = 0; page < pages; page++) {
    files.write(page)
    if (page % 500 === 499) files.save()
  }
  // Every other block becomes free, once a few more flushes have returned. Then hardly any segment is empty.
  for (let page = 0; page < pages; page += 2) {
    files.write(page)
    if (page % 500 === 0) files.save()
  }
  for (let i = 0; i < 8; i++) {
    files.write(0)
    files.save()
  }
  files.change(MOST)
  const size = file.getSize()
  disk.save(false, true)
  expect(file.getSize()).toBe(size)
  files.checkSaved()
})

test("a disk that does not let the file grow is asked again a second later, and not before", () => {
  const files = new Files(4)
  const { file, disk } = files
  const size = file.getSize()
  file.limit = size
  files.saveUntilTight(100)
  const retry = 1000
  let now = Math.floor(performance.now())
  const clock = spyOn(performance, "now").mockImplementation(() => now)
  try {
    disk.growAhead()
    expect(file.getSize()).toBe(size)
    now += retry - 1
    expect(disk.isTight).toBe(false)
    now += 1
    expect(disk.isTight).toBe(true)
    file.limit = Infinity
    disk.growAhead()
    expect(disk.isTight).toBe(false)
    expect(file.getSize()).toBeGreaterThan(size)
  } finally {
    clock.mockRestore()
  }
})

test("a save that needs room asks for it, however short ago the disk did not let the file grow", () => {
  const files = new Files(5)
  const { file, disk, store } = files
  files.saveUntilTight(100)
  const size = file.getSize()
  file.limit = size
  // A save must still be able to grow the file during the pause after a refusal.
  const now = performance.now()
  const clock = spyOn(performance, "now").mockReturnValue(now)
  try {
    disk.growAhead()
    file.limit = Infinity
    for (let round = 0; file.getSize() === size; round++) {
      if (round > 500) throw new Error("the save never grew the file")
      expect(disk.isTight).toBe(false)
      files.change(MOST)
      disk.save()
      expect(store.w[Head.FULL]).toBe(0)
    }
  } finally {
    clock.mockRestore()
  }
  expect(file.getSize()).toBeGreaterThan(size)
  files.checkSaved()
})

/** Delete that file, and save small changes until the volume's file gets shorter. */
function deleteLarge(file: MemoryFile, store: Programs, disk: SharedDisk): void {
  const size = file.getSize()
  expect(store.unlink("/large")).toBe(0)
  expect(store.open("/large", OpenFlag.READ, 0)).toBe(-StoreErrno.NOENT)
  for (let i = 0; file.getSize() >= size; i++) {
    if (i > 100) throw new Error("the file never got shorter")
    const created = store.open(`/${i}`, OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
    expect(created).toBeGreaterThan(0)
    expect(store.close(created)).toBe(0)
    disk.save()
    while (disk.step());
  }
}
test("a file that got shorter does not have to grow again for the next save", () => {
  const { file, disk, store } = new Files(6)
  const h = store.open("/large", OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
  expect(h).toBeGreaterThan(0)
  for (let page = 0; page < LARGE_PAGES; page++) {
    expect(store.write(h, new Uint8Array(PAGE).fill(1), page * PAGE)).toBe(PAGE)
    if (page % 500 === 499) disk.save()
  }
  expect(store.size(h)).toBe(LARGE_PAGES * PAGE)
  expect(store.close(h)).toBe(0)
  disk.save()
  deleteLarge(file, store, disk)
  expect(disk.isTight).toBe(false)
})

test("a volume with very many names keeps room for its next tree when its file gets shorter", () => {
  const sizes = { inodes: 4096, pages: 256 }
  const file = new MemoryFile()
  const { store, disk } = mounted(file, sizes)
  const create = OpenFlag.CREAT | OpenFlag.WRITE
  const save = (): void => expect(store.sync()).toBe(0)
  for (let i = 0; i < DIRECTORIES; i++) {
    expect(store.mkdir(`/d${i}`, 0o755)).toBe(0)
    for (let j = 0; j < NAMES_IN_EACH; j++) {
      const h = store.open(`/d${i}/${`${j}-`.padEnd(250, "x")}`, create, 0o644)
      expect(h).toBeGreaterThan(0)
      expect(store.close(h)).toBe(0)
    }
    save()
  }
  // More than the segments that stay free beside what is promised.
  expect(disk.volume.index.tree.nodes).toBeGreaterThan(6 * SEGMENT_BLOCKS)
  const h = store.open("/large", create, 0o644)
  expect(h).toBeGreaterThan(0)
  const piece = new Uint8Array(100 * PAGE).fill(1)
  const pieces = 200
  for (let i = 0; i < pieces; i++) {
    expect(store.write(h, piece, i * piece.length)).toBe(piece.length)
    save()
  }
  expect(store.size(h)).toBe(pieces * piece.length)
  expect(store.close(h)).toBe(0)
  deleteLarge(file, store, disk)
  expect(disk.isTight).toBe(false)
})
