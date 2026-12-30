import { afterAll, expect, test } from "bun:test"
import { loseDisk } from "../../kernel/core.ts"
import { newStat, OpenFlag, SOURCE_WORDS, Errno } from "../../../kernel/tables/files.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import { Making } from "../../../kernel/core/making.ts"
import { imageFile } from "../elsewhere.ts"
import { MemoryFile } from "../memory-file.ts"
import { beside, type Mounted, mounted, type Sizes } from "../mounted.ts"
import type { Programs } from "../programs.ts"

await chooseForFile(afterAll)

/** Commands start also when the disk is gone: the names of the system's programs don't leave memory with those of other files. */

/** As many rows as a page has. Names begin to leave when fewer than 512 are free. */
const SIZES: Sizes = { inodes: 4096, pages: 256 }
const FOLDERS = 40
const IN_EACH = 100
const PROGRAMS = Array.from({ length: 120 }, (_, i) => `/usr/bin/program${i}`)
const SHELL = "/bin/sh"

const sourceNumber = (i: number): Int32Array => new Int32Array(SOURCE_WORDS).fill(i + 1)

/** The volume as a new page has it, with its programs. */
function opened(file: MemoryFile): Mounted {
  const tab = mounted(file, SIZES)
  const folders = ["/bin", "/usr/bin"].map((path) => ({ kind: Making.DIRECTORY, path }) as const)
  expect(tab.store.make(...folders)).toBe(0)
  for (const [i, path] of PROGRAMS.entries())
    expect(imageFile(tab.store, path, sourceNumber(i), 1)).toBe(0)
  // Another name of the first one is a file of its own.
  expect(imageFile(tab.store, SHELL, sourceNumber(0), 1)).toBe(0)
  return tab
}
function put(store: Programs, path: string): void {
  const h = store.open(path, OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
  expect([path, h > 0]).toEqual([path, true])
  store.close(h)
}
/** More files than the tables have rows, saved a folder at a time. */
function putMany(store: Programs, name: string): void {
  for (let d = 0; d < FOLDERS; d++) {
    expect(store.mkdir(`/work/${name}${d}`, 0o755)).toBe(0)
    for (let i = 0; i < IN_EACH; i++) put(store, `/work/${name}${d}/${i}`)
    expect(store.sync()).toBe(0)
  }
}
const lookFor = (store: Programs, path: string): number => store.stat(path, true, newStat())
/** What another Worker finds once the disk Worker is gone. */
function afterLoss({ store, disk }: Mounted): Programs {
  loseDisk(store.w, store.at, disk.lock.owner)
  return beside(store)
}

test("commands are found when the disk is gone, however many other names there were", () => {
  const file = new MemoryFile()
  for (const name of ["first", "second"]) {
    const tab = opened(file)
    tab.store.mkdir("/work", 0o755)
    putMany(tab.store, name)
    expect(tab.disk.names.evicted).toBeGreaterThan(0)
    const other = afterLoss(tab)
    const missing = PROGRAMS.concat(SHELL).filter((path) => lookFor(other, path) !== 0)
    expect(missing).toEqual([])
    // Only the disk had these.
    expect(lookFor(other, `/work/${name}0/1`)).toBe(-Errno.IO)
  }
})

test("a folder with programs and very many other files leaves room for all the others", () => {
  const { store, disk } = opened(new MemoryFile())
  expect(store.mkdir("/work", 0o755)).toBe(0)
  for (let i = 0; i < 1500; i++) put(store, `/usr/bin/other${i}`)
  putMany(store, "folder")
  expect(disk.names.evicted).toBeGreaterThan(0)
  for (let i = 0; i < 2500; i++) put(store, `/work/${i}`)
  expect(store.sync()).toBe(0)
  for (const path of ["/usr/bin/other1499", "/work/2499", "/work/folder0/0"].concat(PROGRAMS))
    expect([path, lookFor(store, path)]).toEqual([path, 0])
})
