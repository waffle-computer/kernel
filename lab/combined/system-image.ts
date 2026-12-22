/** The released programs: one read-only buffer that every Worker maps. The file store has only their names and sizes. */
import { newStat, ROOT_INO } from "../files/src/store.ts"
import { Device } from "./devices.ts"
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
  const entries = rows.map(({ id, path, aliases }, i) => {
    const entry = { name: id, paths: [path].concat(aliases, id === "dash" ? "/bin/sh" : []), at, size: all[i]!.length }
    view.set(all[i]!, at)
    at += entry.size
    return entry
  })
  return { entries, bytes }
}

const DEVICES = { null: Device.NULL, zero: Device.ZERO, full: Device.FULL, random: Device.RANDOM, urandom: Device.URANDOM, tty: Device.TTY }

/** Put the programs, the devices and the usual directories into the tree. What a saved volume has stays. */
export function installImage(files: Files, image: SystemImage): void {
  for (const dir of ["/bin", "/dev", "/usr/bin"]) files.makeDirs(dir)
  for (const dir of ["/tmp", "/home/user", "/work"]) files.giveDir(dir)
  for (const [name, rdev] of Object.entries(DEVICES)) files.device(`/dev/${name}`, rdev)
  for (const [index, { paths, size }] of image.entries.entries()) {
    for (const path of paths) {
      files.makeDirs(path.slice(0, path.lastIndexOf("/")))
      const out = newStat()
      const known = files.stat(ROOT_INO, path, true, out) === 0 && out.size === size && out.aux === index + 1
      if (!known) files.imageFile(path, index, size)
    }
  }
}
