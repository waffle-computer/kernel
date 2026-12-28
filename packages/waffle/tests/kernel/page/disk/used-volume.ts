/** Volumes that were used for a while, damage in them, and what a start and an erase say. For tests of the disk Worker's side. */
import { expect } from "bun:test"
import { dirname } from "node:path"
import { Making } from "../../../../kernel/core/making.ts"
import { installImage, SystemImage } from "../../../../kernel/late/system-image.ts"
import { oneInEach } from "../../../../kernel/late/start-names.ts"
import { eraseVolume } from "../../../../kernel/page/disk-erase.ts"
import { EMPTIED, mountVolume } from "../../../../kernel/page/disk-mount.ts"
import { openThere } from "../../../../kernel/page/disk-open.ts"
import { ToldFile } from "../../../../kernel/page/disk-progress.ts"
import { STORE_OWNER } from "../../../../kernel/page/disk-sleep.ts"
import { troubleOf } from "../../../../kernel/page/disk-trouble.ts"
import { PageFiles } from "../../../../kernel/page/page-files.ts"
import type { SharedDisk } from "../../../../store/disk/disk.ts"
import { type FirstLook, VolumeFile } from "../../../../store/disk/disk-file.ts"
import type { OpenFile } from "../../../../store/disk/disk-loop.ts"
import type { MakeHelpers } from "../../../../store/disk/helpers.ts"
import { openVolume } from "../../../../store/disk/volume.ts"
import { Errno } from "../../../../vfs/errno.ts"
import { FakeStorage } from "../../../store/fake-storage.ts"
import { MemoryFile } from "../../../store/memory-file.ts"
import { Programs } from "../../../store/programs.ts"
import {
  DISK_OWNER,
  Head,
  Kernel,
  kernelLayout,
  OpenFlag,
  PAGE_OWNER,
  SOURCE_WORDS,
} from "../../core.ts"
import { diskSide } from "../../disk-side.ts"
import { WORKER } from "../../world.ts"
import { memoryFor, pageCore, type TestMemory } from "../api/memory.ts"
import { NO_END } from "../api/start-later.ts"
import { workerOn } from "../beside.ts"

const AT = kernelLayout({ pages: 512, processes: 32 })
export const PAGE = 4096
const DISK = DISK_OWNER + 1
export const HANDOFF_MS = 100
const FILE_MODE = 0o644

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

/** The page has put this there. What is missing on the way comes too. */
export function put(programs: Programs, path: string, bytes = contentsOf(path)): void {
  const errno = programs.make(
    { kind: Making.DIRECTORY, path: dirname(path) },
    { kind: Making.TEXT, path, mode: FILE_MODE, bytes, replaces: true },
  )
  if (errno !== 0) throw new Error(`${path} was not made: ${errno}`)
}
/** All bytes of a file, or an errno below zero. */
export function read(programs: Programs, path: string): Uint8Array | number {
  const file = programs.open(path, OpenFlag.READ, 0)
  if (file < 0) return file
  const bytes = new Uint8Array(programs.size(file))
  const count = programs.read(file, bytes, 0)
  programs.close(file)
  return count < 0 ? count : bytes.subarray(0, count)
}
/** The names in a directory, or an errno below zero. */
export function namesIn(programs: Programs, path: string): string[] | number {
  const directory = programs.open(path, OpenFlag.READ | OpenFlag.DIRECTORY, 0)
  if (directory < 0) return directory
  const names: string[] = []
  const errno = programs.readdir(directory, 0, (name) => names.push(name) > 0)
  programs.close(directory)
  return errno < 0 ? errno : names
}

const makerOn = ({ memory }: TestMemory): MakeHelpers => diskSide(memory, AT).make

/** Most of its names are in the tree and not in the log. */
export async function usedVolume(
  image: SystemImage,
  fill: (programs: Programs) => void,
): Promise<MemoryFile> {
  const file = new MemoryFile()
  const tables = memoryFor(AT)
  const disk = openVolume(tables.memory, AT, DISK, file, undefined, undefined, makerOn(tables))
  const programs = await installed(tables, disk, image)
  fill(programs)
  const save = (): void => expect(programs.sync()).toBe(0)
  save()
  disk.checkpointAt = 1
  for (let i = 0; i < 6; i++) {
    put(programs, `/work/last${i}`)
    save()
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
  erase(image: SystemImage, look?: Partial<FirstLook>): Promise<string> {
    const lock = {
      take: () => Promise.resolve(() => Promise.resolve()),
      isTaken: () => Promise.resolve(false),
      answered: () => Bun.sleep(0),
    }
    return said(
      eraseVolume("one", programsOf(image), HANDOFF_MS, (name, patience, tellStage) =>
        openThere(look)(name, patience, tellStage, lock, this),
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

/** All that a start does with a volume and can't do without. Answers root's programs in that system. */
export async function start(file: MemoryFile, image: SystemImage): Promise<Programs> {
  const storage = new Site(file)
  return startOn(await VolumeFile.open("one", await VolumeFile.root(storage), storage), image)
}
export async function startOn(file: OpenFile, image: SystemImage): Promise<Programs> {
  const tables = memoryFor(AT)
  const told = new ToldFile(file, () => {})
  const { memory } = tables
  const make = makerOn(tables)
  const disk = await mountVolume(memory, AT, told, programsOf(image), undefined, make)
  // The disk Worker does that before it answers anybody.
  if (told.isLost) await told.reopen()
  return installed(tables, disk, image)
}
/** The same without a look at the names before. */
export async function startUnchecked(file: MemoryFile, image: SystemImage): Promise<Programs> {
  const tables = memoryFor(AT)
  return installed(
    tables,
    openVolume(tables.memory, AT, STORE_OWNER, file, undefined, EMPTIED, makerOn(tables)),
    image,
  )
}
/** The volume as it is, with what a start gives away. */
export function programsOn(file: MemoryFile): Programs {
  const tables = memoryFor(AT)
  const { memory } = tables
  const make = makerOn(tables)
  const disk = openVolume(memory, AT, STORE_OWNER, file, undefined, undefined, make)
  return programsWith(memory, disk)
}
const programsWith = (memory: SharedArrayBuffer, disk: SharedDisk): Programs =>
  new Programs(workerOn(memory, AT, WORKER, []), disk)
/** What the page makes when a system begins, with the disk Worker's part in the same thread. */
async function installed(
  { memory, core }: TestMemory,
  disk: SharedDisk,
  image: SystemImage,
): Promise<Programs> {
  const page = new Kernel(memory, AT, PAGE_OWNER)
  page.mutex.mayPark = false
  const files = new PageFiles(memory, AT, NO_END, pageCore(page, core)?.files)
  const end = attend(memory, disk)
  await installImage(files, image).finally(end)
  return programsWith(memory, disk)
}
/** The disk answers the page whenever that waits. Answers how to end it. */
function attend(memory: SharedArrayBuffer, disk: SharedDisk): () => void {
  const kernel = new Kernel(memory, AT, DISK_OWNER)
  disk.onAnswered = () => kernel.wakeDiskWaiters()
  const words = kernel.words.subarray(AT.base)
  let isOver = false
  const turn = (): void => {
    if (isOver) return
    disk.serveLoads()
    if (words[Head.SYNC_WANT] !== words[Head.SYNC_DONE]) disk.commit()
    setImmediate(turn)
  }
  turn()
  return () => void (isOver = true)
}
