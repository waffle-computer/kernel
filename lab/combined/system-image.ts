/** The released programs: one read-only buffer that every Worker maps. The file store has only their names and sizes. */
import { Errno, newStat, ROOT_INO } from "../files/src/store.ts"
import { type MountOptions, Volumes } from "../late/volumes.ts"
import { Device } from "./devices.ts"
import { NONE } from "./kernel/layout.ts"
import type { Files } from "./files.ts"

export interface ProgramRow {
  readonly id: string
  readonly path: string
  readonly aliases: readonly string[]
  readonly prepared?: { readonly output: { readonly sha256: string } }
}
export interface ImageEntry {
  readonly name: string
  /** Names the contents of this version. */
  readonly version: string
  readonly paths: readonly string[]
  readonly at: number
  readonly size: number
}
export interface ImageData {
  readonly entries: readonly ImageEntry[]
  readonly bytes: SharedArrayBuffer
}

const VERSION_BITS = 8
/** FNV-1a. */
function hashOf(text: string): number {
  let hash = 0x811c9dc5
  for (const byte of new TextEncoder().encode(text)) hash = Math.imul(hash ^ byte, 0x01000193)
  return hash >>> 0
}
/**
 * What a volume keeps about a file whose bytes are in the image: which program, and which version of it. It is above zero,
 * and does not depend on the order of the list, which the next image may change. Two versions seldom have the same mark, and
 * then the file still has the new bytes, but the date of the old ones.
 */
export function markOf({ name, version }: Pick<ImageEntry, "name" | "version">): number {
  return (((hashOf(name) << VERSION_BITS) | (hashOf(version) & ((1 << VERSION_BITS) - 1))) & 0x7fffffff) || 1
}

export class SystemImage {
  readonly entries: readonly ImageEntry[]
  private readonly bytes: Uint8Array
  /** By the part of a mark that stands for the name: the place in the list. */
  private readonly places = new Map<number, number>()
  constructor({ entries, bytes }: ImageData) {
    this.entries = entries
    this.bytes = new Uint8Array(bytes)
    for (const [at, entry] of entries.entries()) {
      const name = markOf(entry) >>> VERSION_BITS
      if (this.places.has(name)) throw new Error(`${entry.name} has the same number as ${entries[this.places.get(name)!]!.name}`)
      this.places.set(name, at)
    }
  }
  /** The program that a file's mark stands for, in this image's version of it. `NONE` when the image has no such program. */
  programOf(mark: number): number {
    return mark > 0 ? (this.places.get(mark >>> VERSION_BITS) ?? NONE) : NONE
  }
  bytesOf(index: number): Uint8Array {
    const { at, size } = this.entries[index]!
    return this.bytes.subarray(at, at + size)
  }
  /** The program that has exactly these bytes, or -1. */
  indexOf(bytes: Uint8Array): number {
    return this.entries.findIndex(({ size }, index) => size === bytes.length && same(this.bytesOf(index), bytes))
  }
}

function same(one: Uint8Array, other: Uint8Array): boolean {
  for (let i = 0; i < one.length; i++) if (one[i] !== other[i]) return false
  return true
}

export async function loadImage(rows: readonly ProgramRow[], bytesOf: (id: string) => Promise<Uint8Array>): Promise<ImageData> {
  const all = await Promise.all(rows.map(({ id }) => bytesOf(id)))
  const bytes = new SharedArrayBuffer(all.reduce((sum, { length }) => sum + length, 0))
  const view = new Uint8Array(bytes)
  let at = 0
  const entries = rows.map(({ id, path, aliases, prepared }, i) => {
    const entry = { name: id, version: prepared?.output.sha256 ?? String(all[i]!.length), paths: [path].concat(aliases, id === "dash" ? "/bin/sh" : []), at, size: all[i]!.length }
    view.set(all[i]!, at)
    at += entry.size
    return entry
  })
  return { entries, bytes }
}

const DEVICES = { null: Device.NULL, zero: Device.ZERO, full: Device.FULL, random: Device.RANDOM, urandom: Device.URANDOM, tty: Device.TTY }

/** What the names of the usual descriptors lead to. A link takes a page. */
export const DEVICE_LINKS = { fd: "/proc/self/fd", stdin: "/proc/self/fd/0", stdout: "/proc/self/fd/1", stderr: "/proc/self/fd/2" }
const DEVICE_PAGES = 64

/** One step of the installation, which may be done twice. */
type Step = readonly [what: string, work: () => number]

/** Put the programs, the devices and the usual directories into the tree. What a saved volume has stays. It never waits for room on the disk, and is never refused for want of it. */
export async function installImage(files: Files, image: SystemImage): Promise<void> {
  for (const [what, work] of stepsOf(files, image)) judge(what, await files.patient(() => files.withoutRoom(work)))
}
/** The same at once, for a store whose disk is in the same thread. */
export function installNow(files: Files, image: SystemImage): void {
  for (const [what, work] of stepsOf(files, image)) judge(what, files.withoutRoom(work))
}
const stepsOf = (files: Files, image: SystemImage): Step[] => directories(files).concat(volumes(files), devices(files), programs(files, image))
function judge(what: string, errno: number): void {
  if (errno < 0) throw new Error(`${what}: ${errno}`)
}
/** What is there already is as good. */
const orThere = (errno: number, there: number): number => (errno === there ? 0 : errno)

function directories(files: Files): Step[] {
  const system = ["/bin", "/dev", "/proc", "/usr/bin"].map((dir): Step => [dir, () => files.makeDirs(dir)])
  return system.concat(["/tmp", "/home/user", "/work"].map((dir): Step => [dir, () => files.giveDir(dir)]))
}
/** Volumes that no disk has, and that are made anew each time. */
function volumes(files: Files): Step[] {
  const all = new Volumes(files)
  const wanted: readonly (readonly [string, MountOptions])[] = [["/dev", { pages: DEVICE_PAGES }], ["/proc", { computed: true }]]
  return wanted.map(([path, options]): Step => [`mount ${path}`, () => orThere(all.mount(path, options), -Errno.BUSY)])
}
function devices(files: Files): Step[] {
  const nodes = Object.entries(DEVICES).map(([name, rdev]): Step => [name, () => files.device(`/dev/${name}`, rdev)])
  return nodes.concat(Object.entries(DEVICE_LINKS).map(([name, target]): Step => [name, () => orThere(files.symlink(target, ROOT_INO, `/dev/${name}`), -Errno.EXIST)]))
}
function programs(files: Files, image: SystemImage): Step[] {
  const known = newStat()
  const install = (path: string, mark: number, size: number): number => {
    const errno = files.makeDirs(path.slice(0, path.lastIndexOf("/"))) || files.stat(ROOT_INO, path, true, known)
    if (errno === 0 && known.size === size && known.aux === mark) return 0
    return errno === 0 || errno === -Errno.NOENT ? files.imageFile(path, mark, size) : errno
  }
  return image.entries.flatMap((entry) => entry.paths.map((path): Step => [path, () => install(path, markOf(entry), entry.size)]))
}
