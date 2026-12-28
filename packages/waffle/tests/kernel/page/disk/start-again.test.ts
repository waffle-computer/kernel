/**
 * A start looks again when it can't be sure of what it has found, and when the browser ends the file. It has the same tables each time, so
 * what an earlier try has brought there must not get in its way.
 */
import { afterAll, expect, test } from "bun:test"
import { EMPTIED, needsOf } from "../../../../kernel/page/disk-mount.ts"
import { STORE_OWNER } from "../../../../kernel/page/disk-sleep.ts"
import type { SharedDisk } from "../../../../store/disk/disk.ts"
import { HandleLost } from "../../../../store/disk/disk-file.ts"
import { findName } from "../../../../store/disk/emptied.ts"
import { openVolume, openWithRetries } from "../../../../store/disk/volume.ts"
import { badAt } from "../../../store/bad-file.ts"
import { LoopFile } from "../../../store/disk-day.ts"
import { leavesOf } from "../../../store/leaves.ts"
import { MemoryFile } from "../../../store/memory-file.ts"
import { put as write } from "../../../store/one-value.ts"
import type { Programs } from "../../../store/programs.ts"
import { newStat, ROOT_INO, SharedStore, StoreErrno } from "../../core.ts"
import { memoryFor } from "../api/memory.ts"
import { chooseForFile } from "../../scene.ts"
import {
  AT,
  contentsOf,
  imageOf,
  installed,
  namesIn,
  PAGE,
  programsOf,
  put,
  read,
  start,
  usedAgain,
  usedVolume,
} from "./used-volume.ts"

await chooseForFile(afterAll)

const IMAGE = imageOf(["/usr/bin/sh"])
/** No start needs these folders. Each takes some blocks. */
const MINE = Array.from({ length: 4 }, (_, i) => `/srv/folder${i}/mine`)
const NAMES = 300
/** Every start looks for these first. */
const NEEDED = ["/usr/bin/sh", "/tmp", "/home/user", "/work"]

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
const open = (file: MemoryFile): SharedDisk =>
  openVolume(memoryFor(AT).memory, AT, STORE_OWNER, file)
/** The number of `/tmp`, and the block that has its inode. */
function oldFolder(file: MemoryFile): { readonly old: number; readonly block: number } {
  const disk = open(new MemoryFile(file))
  const { file: old } = findName(disk.index, new TextEncoder().encode(EMPTIED.name))!
  return { old, block: leavesOf(disk).find(({ files }) => files.includes(old))!.block }
}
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

/** The browser ends it at one of the reads. */
class Ending extends LoopFile {
  reads = 0
  endsAt = Infinity
  override read(into: Uint8Array, options: { at: number }): number {
    if (++this.reads === this.endsAt) this.isLost = true
    if (this.isLost) throw new HandleLost("ended")
    return super.read(into, options)
  }
}
interface Started {
  readonly programs: Programs
  /** So many reads were over before it looked for the names, and after that. */
  readonly before: number
  readonly after: number
}
/** A start that looks for more names than the choice of a tree has read. */
async function startOn(file: Ending): Promise<Started> {
  const tables = memoryFor(AT)
  const { memory } = tables
  let before = 0
  const check = (disk: SharedDisk): void => {
    before = file.reads
    const files = new SharedStore(memory, AT, STORE_OWNER)
    files.loader = disk.loader
    for (const path of NEEDED.concat(MINE))
      expect(files.stat(ROOT_INO, path, true, newStat())).not.toBe(-StoreErrno.IO)
  }
  const needs = needsOf(programsOf(IMAGE))
  const disk = await openWithRetries(
    memory,
    AT,
    STORE_OWNER,
    file,
    undefined,
    check,
    EMPTIED,
    needs,
  )
  const after = file.reads
  return { programs: await installed(tables, disk, IMAGE), before, after }
}
test("a page starts when its file ends at any read, also when it has names in memory already", async () => {
  const whole = await volume()
  const { programs, before, after } = await startOn(new Ending(whole))
  expectMine(programs)
  expect(after).toBeGreaterThan(before)
  for (let endsAt = 1; endsAt <= after; endsAt++) {
    const file = new Ending(whole)
    file.endsAt = endsAt
    expectMine((await startOn(file)).programs)
  }
})
