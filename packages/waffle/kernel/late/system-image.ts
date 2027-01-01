/** The released programs: one read-only buffer that every Worker maps. The file store has only their names and sizes. */
import { SOURCE_WORDS } from "../tables/files.ts"
import type { PageFilesInRust, Patient } from "../core.ts"
import { Device } from "../abi/file-calls.ts"
import { NONE } from "../tables/layout.ts"
import { Adapted, makeAdapted } from "./adapted.ts"
import { sourceOf } from "./source.ts"
import { pathsOf, type ProgramRow } from "./start-names.ts"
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

/** The shared memory that it takes. */
export const imageBytes = ({ bytes, vouched, adapted }: ImageData): number =>
  bytes.byteLength + (vouched?.byteLength ?? 0) + (adapted?.byteLength ?? 0)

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
/** The devices that lead to terminals belong to it. */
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

/**
 * Put the programs, the devices and the usual directories into the tree. What a saved volume has stays. It never waits for room on
 * the disk, and is never refused for want of it. `over` ends it, also while it waits for the lock: else it would ask for that for
 * good, and keep the tables.
 */
export async function installImage(
  files: Patient & { readonly isDurable: boolean; readonly inRust: PageFilesInRust },
  image: SystemImage,
  over?: AbortSignal,
): Promise<void> {
  const refused = await files.inRust.image.install(files, image, over)
  if (refused) throw new Error(`${refused.path}: ${refused.errno}`)
}
