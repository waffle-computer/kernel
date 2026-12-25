/** Volumes that were used for a while, damage in them, and what a start and an erase say. For tests of the disk Worker's side. */
import { expect } from "bun:test"
import { installNow, SystemImage } from "../../../../kernel/late/system-image.ts"
import { oneInEach } from "../../../../kernel/late/start-names.ts"
import { eraseVolume } from "../../../../kernel/page/disk-erase.ts"
import { EMPTIED, mountVolume } from "../../../../kernel/page/disk-mount.ts"
import { openThere } from "../../../../kernel/page/disk-open.ts"
import { ToldFile } from "../../../../kernel/page/disk-progress.ts"
import { STORE_OWNER } from "../../../../kernel/page/disk-sleep.ts"
import { troubleOf } from "../../../../kernel/page/disk-trouble.ts"
import type { SharedDisk } from "../../../../store/disk/disk.ts"
import { VolumeFile } from "../../../../store/disk/disk-file.ts"
import { openVolume } from "../../../../store/disk/volume.ts"
import { Errno } from "../../../../vfs/errno.ts"
import { FakeStorage } from "../../../store/fake-storage.ts"
import { MemoryFile } from "../../../store/memory-file.ts"
import {
  begin as beginSystem,
  DISK_OWNER,
  Files,
  kernelLayout,
  newMemory,
  SOURCE_WORDS,
} from "../../core.ts"

const AT = kernelLayout({ pages: 512, processes: 32 })
export const PAGE = 4096
const DISK = DISK_OWNER + 1
export const HANDOFF_MS = 100
const PAGE_CALLS = 1

/** The system of a page that puts programs at these paths. */
export const imageOf = (paths: readonly string[]): SystemImage =>
  new SystemImage({
    entries: paths.map((path, i) => ({
      name: `program${i}`,
      source: new Int32Array(SOURCE_WORDS).fill(i + 1),
      paths: [path],
      at: i,
      size: 1,
    })),
    bytes: new SharedArrayBuffer(Math.max(1, paths.length)),
  })
export const programsOf = ({ entries }: SystemImage): string[] =>
  oneInEach(entries.flatMap(({ paths }) => paths))
export const contentsOf = (path: string): Uint8Array =>
  new TextEncoder().encode(`contents of ${path}`)

/** Most of its names are in the tree and not in the log. */
export function usedVolume(image: SystemImage, fill: (files: Files) => void): MemoryFile {
  const file = new MemoryFile()
  const memory = newMemory(AT)
  const disk = openVolume(memory, AT, DISK, file)
  const files = new Files(memory, AT, PAGE_CALLS)
  files.loader = disk.loader
  files.onSync = () => disk.commit()
  installNow(files, image)
  fill(files)
  files.sync()
  disk.checkpointAt = 1
  for (let i = 0; i < 6; i++) {
    const path = `/work/last${i}`
    files.putNow(path, contentsOf(path))
    files.sync()
    while (disk.step());
  }
  expect(disk.checkpoints).toBeGreaterThan(0)
  return new MemoryFile(file)
}
export function blocksInUse(file: MemoryFile): number[] {
  const all = Array.from({ length: file.getSize() / PAGE }, (_, block) => block * PAGE)
  return all.filter((at) => file.bytesAt(at, PAGE).some((byte) => byte !== 0))
}
export function damagedAt(whole: MemoryFile, at: number): MemoryFile {
  const file = new MemoryFile(whole)
  file.write(
    whole.bytesAt(at, PAGE).map((byte) => byte ^ 0x55),
    { at },
  )
  return file
}

/** A site with this volume, and a runtime's disk Worker or one that erases on it. */
export class Site extends FakeStorage {
  constructor(file?: MemoryFile) {
    super()
    if (file) this.files.set("one.1234", file)
  }
  erase(image: SystemImage): Promise<string> {
    const lock = {
      take: () => Promise.resolve(() => Promise.resolve()),
      isTaken: () => Promise.resolve(false),
      answered: () => Bun.sleep(0),
    }
    return said(
      eraseVolume("one", programsOf(image), HANDOFF_MS, (name, patience, tellStage) =>
        openThere(name, patience, tellStage, lock, this),
      ),
    )
  }
}
export const DONE = "done"
export const CORRUPT = "CORRUPT_DISK"
export const said = (work: Promise<unknown>): Promise<string> =>
  work.then(
    () => DONE,
    (error: unknown) => {
      const trouble = troubleOf(error)
      return "code" in trouble ? trouble.code : (nameOf(trouble.errno) ?? String(trouble.errno))
    },
  )
const nameOf = (errno: number): string | undefined =>
  Object.entries(Errno).find(([, number]) => number === errno)?.[0]

/**
 * Every start has the first one, so a new start ends the one before it. The second one is for starts without a look at the names,
 * which a test compares with the others. Each has 15 MB, and the tests start a volume for every block that is damaged and every
 * read that fails. A memory for each would be gigabytes of garbage.
 */
const [looked, unlooked] = [newMemory(AT), newMemory(AT)]
function cleared(memory: SharedArrayBuffer): SharedArrayBuffer {
  new Uint8Array(memory).fill(0)
  return beginSystem(memory)
}
/** All that a start does with a volume and can't do without. What the one before it answered can't be used any more. */
export async function start(file: MemoryFile, image: SystemImage): Promise<Files> {
  const memory = cleared(looked)
  const storage = new Site(file)
  const opened = await VolumeFile.open("one", await VolumeFile.root(storage), storage)
  const told = new ToldFile(opened, () => {})
  return installed(memory, await mountVolume(memory, AT, told, programsOf(image)), image)
}
/** The same without a look at the names before. It has a memory of its own, so `start` leaves it alone. */
export async function startUnchecked(file: MemoryFile, image: SystemImage): Promise<Files> {
  const memory = cleared(unlooked)
  return installed(memory, openVolume(memory, AT, STORE_OWNER, file, 0, EMPTIED), image)
}
/** The volume as it is, with what a start gives away. */
export function filesIn(file: MemoryFile): Files {
  const memory = newMemory(AT)
  const disk = openVolume(memory, AT, STORE_OWNER, file)
  const files = new Files(memory, AT, PAGE_CALLS)
  files.loader = disk.loader
  return files
}
function installed(memory: SharedArrayBuffer, disk: SharedDisk, image: SystemImage): Files {
  const files = new Files(memory, AT, PAGE_CALLS)
  files.loader = disk.loader
  installNow(files, image)
  return files
}
