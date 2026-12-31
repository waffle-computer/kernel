/** The released programs: one read-only buffer that every Worker maps. The file store has only their names and sizes. */
import { Errno, FileType, newStat, ROOT_INO, SOURCE_WORDS } from "../tables/files.ts"
import type { MountOptions } from "../tables/mounts.ts"
import { Volumes, type Files, type PageFilesInRust } from "../core.ts"
import { Device } from "../abi/file-calls.ts"
import { MAX_TERMINALS, NONE } from "../tables/layout.ts"
import { PTMX, PTY_MAJOR } from "../tables/terminal.ts"
import { Adapted, makeAdapted } from "./adapted.ts"
import { isSameSource, sourceOf } from "./source.ts"
import { directoryOf, OPEN_DIRS, pathsOf, type ProgramRow, TEMPORARY } from "./start-names.ts"
import { FOREIGN, makeVouched, Vouched } from "./vouched.ts"

export interface ImageEntry {
  readonly name: string
  /** Stands for its bytes. A file of it has only this in the store, so an update can never make it another program. */
  readonly source: Int32Array
  readonly paths: readonly string[]
  readonly at: number
  readonly size: number
}
export interface ImageData {
  readonly entries: readonly ImageEntry[]
  readonly bytes: SharedArrayBuffer
  /** Without it nobody hears of a program that the page vouches for. */
  readonly vouched?: SharedArrayBuffer
  /** Nor, without this one, of a file with an adapter. */
  readonly adapted?: SharedArrayBuffer
}

export class SystemImage {
  readonly entries: readonly ImageEntry[]
  private readonly bytes: Uint8Array
  /** What stands for the bytes of each, one after another. */
  private readonly sources: Int32Array
  readonly vouched: Vouched
  readonly adapted: Adapted
  constructor({ entries, bytes, vouched = makeVouched(), adapted = makeAdapted() }: ImageData) {
    if (entries.length > FOREIGN)
      throw new RangeError(
        `the system has ${entries.length} programs, and at most ${FOREIGN} are possible`,
      )
    this.entries = entries
    this.vouched = new Vouched(vouched, entries.length)
    this.adapted = new Adapted(adapted)
    this.bytes = new Uint8Array(bytes)
    this.sources = new Int32Array(entries.length * SOURCE_WORDS)
    for (const [i, { source }] of entries.entries()) this.sources.set(source, i * SOURCE_WORDS)
  }
  /** The program whose bytes these are, or `NONE`. */
  find(source: Int32Array): number {
    return this.findAt(source, 0)
  }
  /** The same for a source among other words, such as those of the store. */
  findAt(words: Int32Array, from: number): number {
    const { sources } = this
    for (let at = 0; at < sources.length; at += SOURCE_WORDS) {
      let i = 0
      while (i < SOURCE_WORDS && sources[at + i] === words[from + i]) i++
      if (i === SOURCE_WORDS) return at / SOURCE_WORDS
    }
    return NONE
  }
  /** For reports. A program that the page vouches for has only its number. */
  nameOf(number: number): string {
    return this.entries[number]?.name ?? `program ${number}`
  }
  sizeOf(index: number): number {
    return this.entries[index]!.size
  }
  bytesOf(index: number): Uint8Array {
    const { at, size } = this.entries[index]!
    return this.bytes.subarray(at, at + size)
  }
  /** What stands for the bytes of this one. */
  sourceOf(index: number): Int32Array {
    return this.entries[index]!.source
  }
  /**
   * The program that has exactly these bytes, or `NONE`. Their hash says so, since the bytes of the program itself may not
   * be here. A file of another size than all programs has is not looked at.
   */
  async copiedIn(bytes: Uint8Array): Promise<number> {
    if (!this.entries.some(({ size }) => size === bytes.length)) return NONE
    return this.find(await sourceOf(bytes))
  }
}

/** A page would take the hashes from its build. Here the programs are often others than the build says. */
export async function loadImage(
  rows: readonly ProgramRow[],
  bytesOf: (id: string) => Promise<Uint8Array>,
): Promise<ImageData> {
  const all = await Promise.all(rows.map(({ id }) => bytesOf(id)))
  const bytes = new SharedArrayBuffer(all.reduce((sum, { length }) => sum + length, 0))
  const view = new Uint8Array(bytes)
  let at = 0
  // The browser can hash one file while the page copies it and the following files into the image.
  const entries = await Promise.all(
    rows.map(async (row, i) => {
      const data = all[i]!
      const source = sourceOf(data)
      const offset = at
      const size = data.length
      view.set(data, offset)
      at += size
      return {
        name: row.id,
        source: await source,
        paths: pathsOf(row),
        at: offset,
        size,
      }
    }),
  )
  return { entries, bytes, vouched: makeVouched(), adapted: makeAdapted() }
}

export const DEVICES = {
  null: Device.NULL,
  zero: Device.ZERO,
  full: Device.FULL,
  random: Device.RANDOM,
  urandom: Device.URANDOM,
}
/** Every program may open them, and they belong to the group of the terminals. */
const TERMINAL_DEVICES = { ptmx: PTMX, tty: Device.TTY }
export const TTY_GROUP = 5
export const TERMINALS = "/dev/pts"

/** What the names of the usual descriptors lead to. A link takes a page. */
export const DEVICE_LINKS = {
  fd: "/proc/self/fd",
  stdin: "/proc/self/fd/0",
  stdout: "/proc/self/fd/1",
  stderr: "/proc/self/fd/2",
}
export const DEVICE_PAGES = 64

/** One step of the installation, which may be done twice. */
export type Step = readonly [what: string, work: () => number]

/**
 * Put the programs, the devices and the usual directories into the tree. What a saved volume has stays. It never waits for room on
 * the disk, and is never refused for want of it. `over` ends it, also while it waits for the lock: else it would ask for that for
 * good, and keep the tables.
 */
export async function installImage(
  files:
    | (Files & { readonly inRust?: undefined })
    | (Pick<Files, "patient" | "isDurable"> & { readonly inRust: PageFilesInRust }),
  image: SystemImage,
  over?: AbortSignal,
): Promise<void> {
  if (files.inRust) {
    const refused = await files.inRust.image.install(files, image, over)
    return judge(refused?.path ?? "", refused?.errno ?? 0)
  }
  const step = (work: () => number) => (): number => {
    over?.throwIfAborted()
    return files.withoutRoom(work)
  }
  for (const [what, work] of stepsOf(files, image)) judge(what, await files.patient(step(work)))
}
/** The same at once, for a store whose disk is in the same thread. */
export function installNow(files: Files, image: SystemImage): void {
  for (const [what, work] of stepsOf(files, image)) judge(what, files.withoutRoom(work))
}
const stepsOf = (files: Files, image: SystemImage): Step[] =>
  directories(files).concat(
    volumes(files),
    devices(files),
    programs(files, image),
    formerPrograms(files, image),
  )
function judge(what: string, errno: number): void {
  if (errno < 0) throw new Error(`${what}: ${errno}`)
}
/** What is there already is as good. */
const orThere = (errno: number, there: number): number => (errno === there ? 0 : errno)

function directories(files: Files): Step[] {
  const system = ["/dev", "/proc"].map((dir): Step => [dir, () => files.makeDirs(dir)])
  return system.concat(
    OPEN_DIRS.map((dir): Step => [dir, () => files.giveDir(dir)]),
    [[`mode of ${TEMPORARY.path}`, () => files.giveMode(TEMPORARY.path, TEMPORARY.mode)]],
  )
}
/** Volumes that no disk has, and that are made anew each time. */
function volumes(files: Files): Step[] {
  const all = new Volumes(files)
  const wanted: readonly (readonly [string, MountOptions])[] = [
    ["/dev", { pages: DEVICE_PAGES }],
    ["/proc", { computed: true }],
  ]
  return wanted.map(([path, options]): Step => [
    `mount ${path}`,
    () => orThere(all.mount(path, options), -Errno.BUSY),
  ])
}
/** What is in `/dev`. */
export const devices = (files: Files): Step[] => usualDevices(files).concat(terminals(files))

function usualDevices(files: Files): Step[] {
  const nodes = Object.entries(DEVICES).map(([name, rdev]): Step => [
    name,
    () => files.device(`/dev/${name}`, rdev),
  ])
  return nodes.concat(
    Object.entries(DEVICE_LINKS).map(([name, target]): Step => [
      name,
      () => orThere(files.symlink(target, ROOT_INO, `/dev/${name}`), -Errno.EXIST),
    ]),
  )
}
function terminals(files: Files): Step[] {
  const shared = Object.entries(TERMINAL_DEVICES).map(([name, rdev]): Step => {
    const path = `/dev/${name}`
    return [path, () => files.device(path, rdev) || files.chown(ROOT_INO, path, 0, TTY_GROUP)]
  })
  // The one beside the terminals is for the system alone, which has no use for it.
  const inner = `${TERMINALS}/ptmx`
  const closed = (): number => files.device(inner, PTMX) || files.chmod(ROOT_INO, inner, 0)
  return shared.concat([
    [TERMINALS, () => files.makeDirs(TERMINALS)],
    [inner, closed],
    [`the names in ${TERMINALS}`, () => nameTerminals(files)],
  ])
}
/** Every number has a name from the start. One that no terminal has can't be opened. */
function nameTerminals(files: Files): number {
  for (let terminal = 0; terminal < MAX_TERMINALS; terminal++) {
    const errno = files.device(`${TERMINALS}/${terminal}`, PTY_MAJOR + terminal)
    if (errno < 0) return errno
  }
  return 0
}
function programs(files: Files, image: SystemImage): Step[] {
  const known = newStat()
  const install = (path: string, { source, size }: ImageEntry): number => {
    const errno =
      files.makeDirs(directoryOf(path), true) || files.stat(ROOT_INO, path, false, known)
    if (
      errno === 0 &&
      known.type === FileType.FILE &&
      known.aux !== 0 &&
      known.size === size &&
      isSameSource(known.source, source)
    )
      return 0
    return errno === 0 || errno === -Errno.NOENT ? files.imageFile(path, source, size) : errno
  }
  return image.entries.flatMap((entry) =>
    entry.paths.map((path): Step => [path, () => install(path, entry)]),
  )
}
/** Those of an older image that this one does not have. What a program has written to since is no longer one of them. */
function formerPrograms(files: Files, image: SystemImage): Step[] {
  const paths = new Set(image.entries.flatMap((entry) => entry.paths))
  const isKnown = (source: Int32Array): boolean => image.find(source) !== NONE
  const clear = (dir: string): number => {
    const names = files.namesIn(dir)
    if (typeof names === "number") return names
    const errors = names
      .map((name) => `${dir}/${name}`)
      .filter((path) => !paths.has(path))
      .map((path) => files.dropImageFile(path, isKnown))
    return Math.min(0, ...errors)
  }
  return Array.from(new Set(Array.from(paths, directoryOf)), (dir): Step => [dir, () => clear(dir)])
}
