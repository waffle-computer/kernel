import { expect, test } from "bun:test"
import {
  Files,
  kernelLayout,
  loseDisk,
  newMemory,
  newStat,
  OpenFlag,
  ROOT_INO,
  SOURCE_WORDS,
  StoreErrno as Errno,
} from "../../kernel/core.ts"
import { installNow, SystemImage } from "../../../kernel/late/system-image.ts"
import type { SharedDisk } from "../../../store/disk/disk.ts"
import { openVolume } from "../../../store/disk/volume.ts"
import { MemoryFile } from "../memory-file.ts"

/** Commands start also when the disk is gone: the names of the system's programs don't leave memory with those of other files. */

const DISK = 9
/** The page's tables have 4,096 rows. Names begin to leave when fewer than 512 are free. */
const AT = kernelLayout()
const FOLDERS = 40
const IN_EACH = 100
const PROGRAMS = Array.from({ length: 120 }, (_, i) => `/usr/bin/program${i}`)
const IMAGE = new SystemImage({
  entries: PROGRAMS.map((path, i) => ({
    name: `program${i}`,
    source: new Int32Array(SOURCE_WORDS).fill(i + 1),
    paths: i === 0 ? [path, "/bin/sh"] : [path],
    at: i,
    size: 1,
    isPrepared: true,
  })),
  bytes: new SharedArrayBuffer(PROGRAMS.length),
})

interface Tab {
  readonly files: Files
  readonly disk: SharedDisk
}
/** The volume as a new page has it, with the disk Worker's part in the same thread. */
function opened(file: MemoryFile): Tab {
  const memory = newMemory(AT)
  const disk = openVolume(memory, AT, DISK, file)
  const files = new Files(memory, AT, 1)
  files.loader = disk.loader
  files.onSync = () => disk.commit()
  installNow(files, IMAGE)
  return { files, disk }
}
function put(files: Files, path: string): void {
  const h = files.open(ROOT_INO, path, OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
  expect([path, h > 0]).toEqual([path, true])
  files.close(h)
}
/** More files than the tables have rows, saved a folder at a time. */
function putMany(files: Files, name: string): void {
  for (let d = 0; d < FOLDERS; d++) {
    expect(files.makeDirs(`/work/${name}${d}`)).toBe(0)
    for (let i = 0; i < IN_EACH; i++) put(files, `/work/${name}${d}/${i}`)
    expect(files.sync()).toBe(0)
  }
}
const lookFor = (files: Files, path: string): number => files.stat(ROOT_INO, path, true, newStat())
/** What another Worker finds once the disk Worker is gone. */
function afterLoss({ files }: Tab): Files {
  loseDisk(files.w, AT, DISK)
  return new Files(files.w.buffer as SharedArrayBuffer, AT, 2)
}

test("commands are found when the disk is gone, however many other names there were", () => {
  const file = new MemoryFile()
  for (const name of ["first", "second"]) {
    const tab = opened(file)
    putMany(tab.files, name)
    expect(tab.disk.names.evicted).toBeGreaterThan(0)
    const files = afterLoss(tab)
    const missing = PROGRAMS.concat("/bin/sh").filter((path) => lookFor(files, path) !== 0)
    expect(missing).toEqual([])
    // Only the disk had these.
    expect(lookFor(files, `/work/${name}0/1`)).toBe(-Errno.IO)
  }
})

test("a folder with programs and very many other files leaves room for all the others", () => {
  const { files, disk } = opened(new MemoryFile())
  for (let i = 0; i < 1500; i++) put(files, `/usr/bin/other${i}`)
  putMany(files, "folder")
  expect(disk.names.evicted).toBeGreaterThan(0)
  for (let i = 0; i < 2500; i++) put(files, `/work/${i}`)
  expect(files.sync()).toBe(0)
  for (const path of ["/usr/bin/other1499", "/work/2499", "/work/folder0/0"].concat(PROGRAMS))
    expect([path, lookFor(files, path)]).toEqual([path, 0])
})
