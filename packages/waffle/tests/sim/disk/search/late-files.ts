import { PAGE } from "../../../../kernel/tables/store.ts"
import { SEGMENT } from "../../../../store/disk/space.ts"

const MIB = 1 << 20
/** These change all the time. */
export const CHANGING = ["/a", "/b", "/c", "/d", "/e"] as const
/** Higher than any other small number in the file. */
export const FIRST_VERSION = 1_000_000
/** Of the files that fill the volume. */
export const FIRST_FILLING = 2 * FIRST_VERSION
const FILLING_PAGES = 16
/** So many of these fill 1 MiB of the volume twice. */
const FILLING_IN_SEGMENT = 8
const MOST_PAGES = 12
/** Any odd number does. It spreads the lengths. */
const SPREAD = 7
const WORDS = PAGE / 4
/** Each page of a file has its version twice, and then its own number. */
const NAME_WORDS = 3
const INDEX_WORD = NAME_WORDS - 1

const pageName = (version: number, index: number): number => version * FILLING_PAGES + index

/** What a block of the volume's file has of a file's contents, as one number. 0 when it has something else. */
export function pageIn(bytes: Uint8Array): number {
  const [first, second, index] = new Int32Array(bytes.slice(0, NAME_WORDS * 4).buffer)
  return first === second && first! > FIRST_VERSION ? pageName(first!, index!) : 0
}

/**
 * The files of one history and what is in them. A version is a number that no other write has. With a limit the volume's
 * file may not get longer than that, files that nobody changes fill most of it, and the others have several pages.
 */
export class LateFiles {
  /** In bytes, or 0. */
  readonly limit: number
  readonly filling: readonly string[]
  readonly names: readonly string[]
  constructor(limitMiB: number) {
    this.limit = limitMiB * MIB
    const count = (this.limit / SEGMENT) * FILLING_IN_SEGMENT
    this.filling = Array.from({ length: count }, (_, i) => `/full${i}`)
    this.names = (CHANGING as readonly string[]).concat(this.filling)
  }
  get isLimited(): boolean {
    return this.limit > 0
  }
  /** In pages. */
  lengthOf(version: number): number {
    if (!this.isLimited) return 1
    return version > FIRST_FILLING ? FILLING_PAGES : 1 + ((version * SPREAD) % MOST_PAGES)
  }
  pagesOf(version: number): readonly number[] {
    return Array.from({ length: this.lengthOf(version) }, (_, i) => pageName(version, i))
  }
  contentsOf(version: number): Uint8Array {
    const length = this.lengthOf(version)
    const words = new Int32Array(length * WORDS).fill(version)
    for (let i = 0; i < length; i++) words[i * WORDS + INDEX_WORD] = i
    return new Uint8Array(words.buffer)
  }
  /** Whether every word of a page is as it was written. */
  isPage(page: Int32Array, version: number, index: number): boolean {
    for (let i = 0; i < WORDS; i++)
      if (page[i] !== (i === INDEX_WORD ? index : version)) return false
    return true
  }
}
