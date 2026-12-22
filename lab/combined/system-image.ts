/** The released programs: one read-only buffer that every Worker maps. The file store has only their names and sizes. */
import { FileType, newStat, ROOT_INO, SOURCE_WORDS } from "../files/src/store.ts"
import { Device } from "./calls.ts"
import type { Files } from "./files.ts"

export interface ProgramRow {
  readonly id: string
  readonly path: string
  readonly aliases: readonly string[]
  /** What the build says about the bytes that the page serves. */
  readonly prepared?: { readonly output: { readonly sha256: string } }
}
export interface ImageEntry {
  readonly name: string
  readonly paths: readonly string[]
  readonly at: number
  readonly size: number
  /** The SHA-256 of its bytes. This is what a file of it has in the store, so an update can never make it another program. */
  readonly source: Int32Array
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
  /** Which one has these bytes, or -1. */
  find(source: Int32Array, size: number): number {
    return this.entries.findIndex((entry) => entry.size === size && isSame(entry.source, source))
  }
  bytesOf(index: number): Uint8Array {
    const { at, size } = this.entries[index]!
    return this.bytes.subarray(at, at + size)
  }
}

const HEX = 16
async function sourceOf(bytes: Uint8Array, known: string | undefined): Promise<Int32Array> {
  if (!known) return new Int32Array(await crypto.subtle.digest("SHA-256", bytes.slice()))
  const hash = Uint8Array.from({ length: SOURCE_WORDS * 4 }, (_, i) => parseInt(known.slice(i * 2, i * 2 + 2), HEX))
  return new Int32Array(hash.buffer)
}
const isSame = (a: Int32Array, b: Int32Array): boolean => a.every((word, i) => word === b[i])

export async function loadImage(rows: readonly ProgramRow[], bytesOf: (id: string) => Promise<Uint8Array>): Promise<ImageData> {
  const all = await Promise.all(rows.map(({ id }) => bytesOf(id)))
  const sources = await Promise.all(rows.map(({ prepared }, i) => sourceOf(all[i]!, prepared?.output.sha256)))
  const bytes = new SharedArrayBuffer(all.reduce((sum, { length }) => sum + length, 0))
  const view = new Uint8Array(bytes)
  let at = 0
  const entries = rows.map(({ id, path, aliases }, i) => {
    const entry = { name: id, paths: [path].concat(aliases, id === "dash" ? "/bin/sh" : []), at, size: all[i]!.length, source: sources[i]! }
    view.set(all[i]!, at)
    at += entry.size
    return entry
  })
  return { entries, bytes }
}

const DEVICES = { null: Device.NULL, zero: Device.ZERO, full: Device.FULL, random: Device.RANDOM, urandom: Device.URANDOM, tty: Device.TTY }

/** Put the programs, the devices and the usual directories into the tree. What a saved volume has stays. */
export function installImage(files: Files, image: SystemImage): void {
  for (const dir of ["/bin", "/dev", "/usr/bin", "/tmp", "/home/user", "/work"]) files.makeDirs(dir)
  for (const [name, rdev] of Object.entries(DEVICES)) files.device(`/dev/${name}`, rdev)
  for (const { paths, size, source } of image.entries) {
    for (const path of paths) {
      files.makeDirs(path.slice(0, path.lastIndexOf("/")))
      const out = newStat()
      const known = files.stat(ROOT_INO, path, true, out) === 0 && out.type === FileType.FILE && out.aux !== 0 && out.size === size && isSame(out.source, source)
      if (!known) files.imageFile(path, source, size)
    }
  }
}
