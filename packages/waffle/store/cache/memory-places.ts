import { PAGE } from "../../kernel/tables/store.ts"

/** Pages of one stretch of memory: 1 MiB. */
const CHUNK_PAGES = 256
const CHUNK_BITS = 8

interface Chunk {
  readonly bytes: Uint8Array<ArrayBuffer>
  /** Whose page a place has: the row of the file, or 0 for a free one, and which page it is. */
  readonly rows: Int32Array
  readonly indexes: Int32Array
  /** The free places, and how many there are. */
  readonly free: Uint8Array
  left: number
}

/**
 * Pages of files in memory for which the page cache has no room. They are in this Worker's own memory, which grows and
 * shrinks with them. Places count from 1, so that one, negated, can stand in a file's page map.
 */
export class MemoryPlaces {
  private readonly chunks: (Chunk | undefined)[] = []
  /** No chunk before this one has a free place. */
  private firstWithRoom = 0
  used = 0
  constructor(readonly limit: number) {}

  get isFull(): boolean {
    return this.used >= this.limit
  }
  /** The last place that could be in use. */
  get last(): number {
    return this.chunks.length * CHUNK_PAGES
  }

  /** Keep a page. There must be room. */
  put(row: number, index: number, page: Uint8Array): number {
    while (this.chunks[this.firstWithRoom]?.left === 0) this.firstWithRoom++
    const which = this.firstWithRoom
    const chunk = (this.chunks[which] ??= newChunk())
    const within = chunk.free[--chunk.left]!
    chunk.rows[within] = row
    chunk.indexes[within] = index
    chunk.bytes.set(page, within * PAGE)
    this.used++
    return which * CHUNK_PAGES + within + 1
  }
  /** The page at `place`. Only until the next change here. */
  page(place: number): Uint8Array {
    const { chunk, within } = this.find(place)
    return chunk!.bytes.subarray(within * PAGE, (within + 1) * PAGE)
  }
  free(place: number): void {
    const { which, chunk, within } = this.find(place)
    chunk!.rows[within] = 0
    chunk!.free[chunk!.left++] = within
    this.used--
    this.firstWithRoom = Math.min(this.firstWithRoom, which)
    if (chunk!.left === CHUNK_PAGES) {
      // Now, and not when the engine finds time for it. Files would come and go faster than that, and the page grow.
      chunk!.bytes.buffer.transfer(0)
      this.chunks[which] = undefined
    }
    while (this.chunks.length > 0 && this.chunks[this.chunks.length - 1] === undefined)
      this.chunks.pop()
  }
  /** The row of the file whose page is here, or 0. */
  rowOf(place: number): number {
    const { chunk, within } = this.find(place)
    return chunk ? chunk.rows[within]! : 0
  }
  indexOf(place: number): number {
    const { chunk, within } = this.find(place)
    return chunk!.indexes[within]!
  }

  private find(place: number): { which: number; chunk: Chunk | undefined; within: number } {
    const which = (place - 1) >> CHUNK_BITS
    return { which, chunk: this.chunks[which], within: (place - 1) & (CHUNK_PAGES - 1) }
  }
}

function newChunk(): Chunk {
  return {
    bytes: new Uint8Array(CHUNK_PAGES * PAGE),
    rows: new Int32Array(CHUNK_PAGES),
    indexes: new Int32Array(CHUNK_PAGES),
    // The lowest place is taken first, so that pages of a file lie in a row.
    free: Uint8Array.from({ length: CHUNK_PAGES }, (_, i) => CHUNK_PAGES - 1 - i),
    left: CHUNK_PAGES,
  }
}
