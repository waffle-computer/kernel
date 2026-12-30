/** Volumes that were used for a while, damage in them, and what a start and an erase say. For tests of the disk Worker's side. */
import { expect } from "bun:test"
import { dirname } from "node:path"
import { Making } from "../../../../kernel/core/making.ts"
import { installImage, SystemImage } from "../../../../kernel/late/system-image.ts"
import { oneInEach } from "../../../../kernel/late/start-names.ts"
import { eraseVolume } from "../../../../kernel/page/disk-erase.ts"
import { EMPTIED, mountVolume, needsOf } from "../../../../kernel/page/disk-mount.ts"
import { openThere } from "../../../../kernel/page/disk-open.ts"
import { ToldFile } from "../../../../kernel/page/disk-progress.ts"
import { STORE_OWNER } from "../../../../kernel/page/disk-sleep.ts"
import { troubleOf } from "../../../../kernel/page/disk-trouble.ts"
import { PageFiles } from "../../../../kernel/page/page-files.ts"
import type { SharedDisk } from "../../../../store/disk/disk.ts"
import { type FirstLook, VolumeFile } from "../../../../store/disk/disk-file.ts"
import type { OpenFile } from "../../../../store/disk/disk-loop.ts"
import type { MakeHelpers } from "../../../../store/disk/helpers.ts"
import { type Needs, openVolume } from "../../../../store/disk/volume.ts"
import type { Emptied } from "../../../../store/disk/emptied.ts"
import { Errno } from "../../../../vfs/errno.ts"
import { FakeStorage } from "../../../store/fake-storage.ts"
import { MemoryFile } from "../../../store/memory-file.ts"
import { put as write } from "../../../store/one-value.ts"
import { Programs } from "../../../store/programs.ts"
import { DISK_OWNER, PAGE_OWNER } from "../../../../kernel/tables/layout.ts"
import { Head } from "../../../../kernel/tables/store.ts"
import { Kernel } from "../../core.ts"
import { kernelLayout } from "../../../../kernel/tables/memory.ts"
import { OpenFlag, SOURCE_WORDS } from "../../../../kernel/tables/files.ts"
import { diskSide } from "../../disk-side.ts"
import { WORKER } from "../../world.ts"
import { memoryFor, pageCore, type TestMemory } from "../api/memory.ts"
import { NO_END } from "../api/start-later.ts"
import { workerOn } from "../beside.ts"

export const AT = kernelLayout({ pages: 512, processes: 32 })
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
interface Opening {
  readonly emptied?: Emptied | null
  readonly needs?: Needs
}
/** The volume in `file`, as the disk Worker with this number opens it in these tables. */
const openOn = (
  tables: TestMemory,
  owner: number,
  file: MemoryFile,
  { emptied, needs }: Opening = {},
): SharedDisk =>
  openVolume(
    tables.memory,
    AT,
    owner,
    file,
    undefined,
    emptied ?? undefined,
    makerOn(tables),
    needs,
  )

/** Most of its names are in the tree and not in the log. */
export async function usedVolume(
  image: SystemImage,
  fill: (programs: Programs) => void,
): Promise<MemoryFile> {
  const file = new MemoryFile()
  const tables = memoryFor(AT)
  const disk = openOn(tables, DISK, file)
  const programs = await installed(tables, disk, image)
  fill(programs)
  writeAll(programs, disk)
  return new MemoryFile(file)
}
/** The next start gives `/tmp` away when something is in it. The new one gets a number behind those of all files that are there already. */
export function usedAgain(before: MemoryFile, fill: (programs: Programs) => void): MemoryFile {
  const file = new MemoryFile(before)
  const tables = memoryFor(AT)
  const disk = openOn(tables, DISK, file, { emptied: EMPTIED })
  const programs = programsWith(tables.memory, disk)
  fill(programs)
  writeAll(programs, disk)
  return new MemoryFile(file)
}
function writeAll(programs: Programs, disk: SharedDisk): void {
  const save = (): void => expect(programs.sync()).toBe(0)
  save()
  disk.checkpointAt = 1
  for (let i = 0; i < 6; i++) {
    // An earlier start can have made this one. As a program writes, it waits for the disk then.
    expect(write(programs, `/work/last${i}`, i)).toBe(PAGE)
    save()
    while (disk.step());
  }
  expect(disk.checkpoints).toBeGreaterThan(0)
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
      isLeft: () => Promise.resolve(false),
      tellFile: () => Promise.resolve(),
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

/** A site's file as a disk Worker opens it. */
export async function siteFile(file: MemoryFile): Promise<VolumeFile> {
  const storage = new Site(file)
  return VolumeFile.open("one", await VolumeFile.root(storage), storage)
}
/** All that a start does with a volume and can't do without. Answers root's programs in that system. */
export const start = async (file: MemoryFile, image: SystemImage): Promise<Programs> =>
  startOn(await siteFile(file), image)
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
/** Only the choice of a tree, by what a start needs. Nobody looks for a name in memory. A tab's start gives nothing away. */
export const chosen = async (
  file: MemoryFile,
  image: SystemImage,
  emptied: Emptied | null = EMPTIED,
): Promise<SharedDisk> =>
  openOn(memoryFor(AT), STORE_OWNER, file, { emptied, needs: needsOf(programsOf(image)) })
interface Started {
  readonly disk: SharedDisk
  readonly programs: Programs
}
/** The same as `start`, but nobody has asked for a name before the system is installed. So this fails only when that can't be done. */
export async function startOf(
  file: MemoryFile,
  image: SystemImage,
  emptied: Emptied | null = EMPTIED,
): Promise<Started> {
  const tables = memoryFor(AT)
  const disk = openOn(tables, STORE_OWNER, file, { emptied })
  return { disk, programs: await installed(tables, disk, image) }
}
export const startUnchecked = async (...of: Parameters<typeof startOf>): Promise<Programs> =>
  (await startOf(...of)).programs
/** The volume as it is, with what a start gives away. */
export function programsOn(file: MemoryFile): Programs {
  const tables = memoryFor(AT)
  return programsWith(tables.memory, openOn(tables, STORE_OWNER, file))
}
/** Without `disk` it is on another thread, and brings contents in by itself. */
export const programsWith = (memory: SharedArrayBuffer, disk?: SharedDisk): Programs =>
  new Programs(workerOn(memory, AT, WORKER, []), disk)
/** What the page makes when a system begins, with the disk Worker's part in the same thread. */
async function installed(
  tables: TestMemory,
  disk: SharedDisk,
  image: SystemImage,
): Promise<Programs> {
  const end = attend(tables.memory, disk)
  await install(tables, image).finally(end)
  return programsWith(tables.memory, disk)
}
/** The page's own part of that. */
export function install({ memory, core }: TestMemory, image: SystemImage): Promise<void> {
  const page = new Kernel(memory, AT, PAGE_OWNER)
  page.mutex.mayPark = false
  return installImage(new PageFiles(memory, AT, NO_END, pageCore(page, core)?.files), image)
}
/** The disk answers the page whenever that waits. Answers how to end it. */
function attend(memory: SharedArrayBuffer, disk: SharedDisk): () => void {
  diskSide(memory, AT).wakes(disk)
  const words = new Int32Array(memory, AT.base * Int32Array.BYTES_PER_ELEMENT)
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
