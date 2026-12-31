/** A start looks again when the device doesn't give something, and goes on without it when that never comes. */
import { afterAll, expect, test } from "bun:test"
import { EMPTIED } from "../../../../kernel/page/disk-mount.ts"
import { STORE_OWNER } from "../../../../kernel/page/disk-sleep.ts"
import type { SharedDisk } from "../../../../store/disk/disk.ts"
import { findName } from "../../../../store/disk/emptied.ts"
import { openVolume, readWithRetries } from "../../../../store/disk/volume.ts"
import { badAt } from "../../../store/bad-file.ts"
import { leavesOf } from "../../../store/leaves.ts"
import { MemoryFile } from "../../../store/memory-file.ts"
import { put as write } from "../../../store/one-value.ts"
import type { Programs } from "../../../store/programs.ts"
import { memoryFor } from "../api/memory.ts"
import { diskSide } from "../../disk-side.ts"
import { chooseForFile } from "../../scene.ts"
import {
  AT,
  contentsOf,
  imageOf,
  namesIn,
  PAGE,
  put,
  read,
  siteFile,
  start,
  usedAgain,
  usedVolume,
} from "./used-volume.ts"

await chooseForFile(afterAll)

const IMAGE = imageOf(["/usr/bin/sh"])
/** No start needs these folders. Each takes some blocks. */
const MINE = Array.from({ length: 4 }, (_, i) => `/srv/folder${i}/mine`)
const NAMES = 300

const volume = (): Promise<MemoryFile> =>
  usedVolume(IMAGE, (programs) => {
    for (const path of MINE) {
      put(programs, path)
      for (let i = 0; i < NAMES; i++)
        put(programs, `${path}-and-a-long-name-${i}`, new Uint8Array())
    }
  })
function expectMine(programs: Programs): void {
  for (const path of MINE) expect(read(programs, path)).toEqual(contentsOf(path))
}

const ROOTS = [0, 1]
test.each(ROOTS)("a page starts when the device doesn't give root record %i", async (block) => {
  const whole = await volume()
  for (const times of [1, Infinity])
    expectMine(await start(Object.assign(badAt(whole, block), { times }), IMAGE))
})

const crowd = (programs: Programs, folder: string): void => {
  for (let i = 0; i < NAMES; i++) put(programs, `${folder}/name${i}`, new Uint8Array())
}
/** Opens it on new tables, as it is. A start would give `/tmp` away. */
function open(file: MemoryFile): SharedDisk {
  const { memory } = memoryFor(AT)
  const { make } = diskSide(memory, AT)
  return openVolume(memory, AT, STORE_OWNER, file, undefined, undefined, make)
}
/** The number of `/tmp`, and the block that has its inode. */
function oldFolder(file: MemoryFile): { readonly old: number; readonly block: number } {
  const disk = open(new MemoryFile(file))
  const { file: old } = findName(disk.index, EMPTIED.name)!
  return { old, block: leavesOf(disk).find(({ files }) => files.includes(old))!.block }
}
/** The new `/tmp` gets the next number. Without that place in the tree, the start could only take the old name away. */
test("a start puts a new /tmp there also when the device gives the place for it only after some tries", async () => {
  const whole = usedAgain(await volume(), (programs) => {
    put(programs, "/tmp/first")
    crowd(programs, "/srv/old")
  })
  const { block } = leavesOf(open(new MemoryFile(whole))).at(-1)!
  for (const times of [1, 2, 3, 4]) {
    const file = await siteFile(Object.assign(badAt(whole, block), { times }))
    const name = await readWithRetries(file, ({ index }) => findName(index, EMPTIED.name), EMPTIED)
    expect([times, name !== undefined]).toEqual([times, true])
  }
})
/** The old `/tmp` has no name from then on, and nobody would ever free what it has when its own entry doesn't say so. */
test("the old /tmp is freed also when the device gives its inode only after some tries", async () => {
  // Its inode is behind those of other files once a start has given it away.
  const used = usedAgain(await volume(), (programs) => {
    put(programs, "/tmp/first")
    crowd(programs, "/srv/old")
  })
  const whole = usedAgain(used, (programs) => {
    crowd(programs, "/srv/more")
    put(programs, "/tmp/second")
  })
  const { old, block } = oldFolder(whole)
  // One look can ask for it twice: with the nodes beside it, and alone.
  for (const times of [1, 2, 3, 4, Infinity]) {
    const file = Object.assign(badAt(whole, block), { times })
    const programs = await start(file, IMAGE)
    expectMine(programs)
    expect(namesIn(programs, "/tmp")).toEqual([".", ".."])
    if (times === Infinity) continue
    // As a program writes, which can wait for the disk.
    expect([write(programs, "/work/mine", 1), programs.sync()]).toEqual([PAGE, 0])
    const { index } = open(new MemoryFile(file))
    expect([index.orphans().includes(old), index.problems()]).toEqual([true, []])
  }
})
