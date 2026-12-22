/** The released programs: one read-only buffer that every Worker maps. The file store has only their names and sizes. */
import { Errno, newStat, ROOT_INO } from "../files/src/store.ts"
import { Volumes } from "../late/volumes.ts"
import { Device } from "./calls.ts"
import type { Files } from "./files.ts"

export interface ProgramRow {
  readonly id: string
  readonly path: string
  readonly aliases: readonly string[]
}
export interface ImageEntry {
  readonly name: string
  readonly paths: readonly string[]
  readonly at: number
  readonly size: number
}
export interface ImageData {
  readonly entries: readonly ImageEntry[]
  readonly bytes: SharedArrayBuffer
}

export class SystemImage {
  readonly entries: readonly ImageEntry[]
  private readonly bytes: Uint8Array
  constructor({ entries, bytes }: ImageData) {
    this.entries = entries
    this.bytes = new Uint8Array(bytes)
  }
  bytesOf(index: number): Uint8Array {
    const { at, size } = this.entries[index]!
    return this.bytes.subarray(at, at + size)
  }
}

export async function loadImage(rows: readonly ProgramRow[], bytesOf: (id: string) => Promise<Uint8Array>): Promise<ImageData> {
  const all = await Promise.all(rows.map(({ id }) => bytesOf(id)))
  const bytes = new SharedArrayBuffer(all.reduce((sum, { length }) => sum + length, 0))
  const view = new Uint8Array(bytes)
  let at = 0
  const entries = rows.map(({ id, path, aliases }, i) => {
    const entry = { name: id, paths: [path].concat(aliases, id === "dash" ? "/bin/sh" : []), at, size: all[i]!.length }
    view.set(all[i]!, at)
    at += entry.size
    return entry
  })
  return { entries, bytes }
}

const DEVICES = { null: Device.NULL, zero: Device.ZERO, full: Device.FULL, random: Device.RANDOM, urandom: Device.URANDOM, tty: Device.TTY }

/** What the names of the usual descriptors lead to. A link takes a page. */
const DEVICE_LINKS = { fd: "/proc/self/fd", stdin: "/proc/self/fd/0", stdout: "/proc/self/fd/1", stderr: "/proc/self/fd/2" }
const DEVICE_PAGES = 64

/** Volumes that no disk has, and that are made anew each time. */
function mountSystem(files: Files): void {
  const volumes = new Volumes(files)
  for (const [path, options] of [["/dev", { pages: DEVICE_PAGES }], ["/proc", { computed: true }]] as const) {
    const errno = volumes.mount(path, options)
    if (errno < 0 && errno !== -Errno.BUSY) throw new Error(`mount ${path}: ${errno}`)
  }
  for (const [name, rdev] of Object.entries(DEVICES)) files.device(`/dev/${name}`, rdev)
  for (const [name, target] of Object.entries(DEVICE_LINKS)) files.symlink(target, ROOT_INO, `/dev/${name}`)
}

/** Put the programs, the devices and the usual directories into the tree. What a saved volume has stays. */
export function installImage(files: Files, image: SystemImage): void {
  for (const dir of ["/bin", "/dev", "/proc", "/usr/bin"]) files.makeDirs(dir)
  for (const dir of ["/tmp", "/home/user", "/work"]) files.giveDir(dir)
  mountSystem(files)
  for (const [index, { paths, size }] of image.entries.entries()) {
    for (const path of paths) {
      files.makeDirs(path.slice(0, path.lastIndexOf("/")))
      const out = newStat()
      const known = files.stat(ROOT_INO, path, true, out) === 0 && out.size === size && out.aux === index + 1
      if (!known) files.imageFile(path, index, size)
    }
  }
}
