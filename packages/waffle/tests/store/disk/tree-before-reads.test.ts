import { afterAll, expect, test } from "bun:test"
import { checkDisk } from "../../kernel/audit/disk.ts"
import { OpenFlag, Errno } from "../../../kernel/tables/files.ts"
import { PAGE } from "../../../kernel/tables/store.ts"
import { Damaged } from "../../../store/disk/damage.ts"
import { HandleLost } from "../../../store/disk/disk-file.ts"
import { MemoryFile } from "../memory-file.ts"
import { type Mounted, mounted, type Sizes } from "../mounted.ts"
import type { Programs } from "../programs.ts"
import { chooseForFile } from "../../kernel/scene.ts"

await chooseForFile(afterAll)

/**
 * The browser ends the file while a commit brings the tree up to date. What programs have changed is taken from memory by then, and
 * its pages may leave, but the tree doesn't have it yet. Before the next commit gets that far, a program reads.
 */
const SIZES: Sizes = { inodes: 64, pages: 64 }
/** More pages than the row of a file names, so it has a map. */
const LARGE = 20
const [OLD, NEW, CHANGED] = [1, 2, 3]

function write(store: Programs, path: string, value: number, pages: number): void {
  const h = store.open(path, OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
  for (let page = 0; page < pages; page++)
    expect(store.write(h, new Uint8Array(PAGE).fill(value), page * PAGE)).toBe(PAGE)
  store.close(h)
}
/** What the pages of a file are filled with, or the errors. */
function valuesOf(store: Programs, path: string, pages: number): number[] {
  const h = store.open(path, OpenFlag.READ, 0)
  const bytes = new Uint8Array(PAGE)
  const values = Array.from({ length: pages }, (_, page) => {
    const count = store.read(h, bytes, page * PAGE)
    const isEven = count === PAGE && bytes.every((byte) => byte === bytes[0])
    return isEven ? bytes[0]! : Math.min(-1, count)
  })
  store.close(h)
  return values
}
/** The first two bytes of each page, and the last one. */
function endsOf(store: Programs, path: string, pages: number): number[][] {
  const h = store.open(path, OpenFlag.READ, 0)
  const bytes = new Uint8Array(PAGE)
  const ends = Array.from({ length: pages }, (_, page) => {
    expect(store.read(h, bytes, page * PAGE)).toBe(PAGE)
    return [bytes[0]!, bytes[1]!, bytes[PAGE - 1]!]
  })
  store.close(h)
  return ends
}
/** A saved volume, opened again, that has saved something since. */
function reopened(): Mounted & { file: MemoryFile } {
  const file = new MemoryFile()
  const { store } = mounted(file, SIZES)
  // Its number is not used again, so the numbers of the others are not those of their rows after the next start.
  write(store, "/gone", OLD, 1)
  expect(store.unlink("/gone")).toBe(0)
  expect(store.sync()).toBe(0)
  write(store, "/large", OLD, LARGE)
  write(store, "/small", OLD, 1)
  write(store, "/fill", OLD, SIZES.pages)
  expect(store.sync()).toBe(0)
  const next = mounted(file, SIZES)
  write(next.store, "/fill", OLD, 1)
  expect(next.store.sync()).toBe(0)
  return { file, ...next }
}
/** The file ends while the tree gets the records at this place of those that a save has taken. */
function endIn({ index }: Mounted["disk"], place: number): void {
  const { apply } = index
  let applied = 0
  index.apply = (words, blocks) => {
    if (++applied < place) return apply.call(index, words, blocks)
    index.apply = apply
    throw new HandleLost("ended")
  }
}

// Those of the files, and those that say where their contents are.
test.each([1, 2])(
  "what programs have written is there when a read comes before the tree has it, cut off at records %i",
  (place) => {
    const { store, disk, file } = reopened()
    write(store, "/large", NEW, LARGE)
    write(store, "/small", NEW, 1)
    endIn(disk, place)
    disk.save(true)
    expect(disk.isStillMine()).toBe(true)
    // Right after its network process has restarted, WebKit says for a moment that there is no room.
    file.isDiskFull = true
    disk.save(true)
    expect(disk.isRefusing).toBe(true)
    file.isDiskFull = false
    const isRight = (from: Programs): void => {
      // All other pages leave memory for these, and then the map that names them does.
      for (let times = 0; times < 3; times++) valuesOf(from, "/fill", SIZES.pages)
      expect(valuesOf(from, "/small", 1)).toEqual([NEW])
      expect(valuesOf(from, "/large", LARGE)).toEqual(Array.from({ length: LARGE }, () => NEW))
    }
    isRight(store)
    expect(store.sync()).toBe(0)
    isRight(store)
    expect(checkDisk(store, disk)).toEqual([])
    isRight(mounted(file, SIZES).store)
  },
)

test("what a program changes in a page goes to what it has written there before, and not to what was there before that", () => {
  const { store, disk, file } = reopened()
  write(store, "/large", NEW, LARGE)
  endIn(disk, 2)
  disk.save(true)
  expect(disk.isStillMine()).toBe(true)
  // All other pages leave memory for these, and then the map that names them does.
  for (let times = 0; times < 3; times++) valuesOf(store, "/fill", SIZES.pages)
  const h = store.open("/large", OpenFlag.WRITE, 0)
  const written = Array.from({ length: LARGE }, (_, page) =>
    store.write(h, new Uint8Array([CHANGED]), page * PAGE),
  )
  store.close(h)
  expect(store.sync()).toBe(0)
  const wanted = Array.from({ length: LARGE }, () => [CHANGED, NEW, NEW])
  expect(endsOf(store, "/large", LARGE)).toEqual(wanted)
  expect(endsOf(mounted(file, SIZES).store, "/large", LARGE)).toEqual(wanted)
  expect(written).toEqual(Array.from({ length: LARGE }, () => 1))
})

test("when the tree can never have the places of new contents, only the files that have them can't be read", () => {
  const { store, disk } = reopened()
  write(store, "/large", NEW, LARGE)
  write(store, "/small", NEW, 1)
  // The records of the files come first. Those of their contents need a node that is damaged.
  const { index } = disk
  const { apply } = index
  let applied = 0
  index.apply = (words, blocks) => {
    if (++applied > 1) throw new Damaged("a node")
    apply.call(index, words, blocks)
  }
  expect(store.sync()).toBe(-Errno.IO)
  for (let times = 0; times < 3; times++)
    expect(valuesOf(store, "/fill", SIZES.pages)).toEqual(
      Array.from({ length: SIZES.pages }, () => OLD),
    )
  // An error, and not what was there before.
  expect(valuesOf(store, "/small", 1)).toEqual([-Errno.IO])
  expect(valuesOf(store, "/large", LARGE)).toEqual(Array.from({ length: LARGE }, () => -Errno.IO))
})
