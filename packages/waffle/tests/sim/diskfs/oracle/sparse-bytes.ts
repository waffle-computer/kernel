import { bytesEqual } from "../../../../vfs/bytes.js"
import { BLOCK_SIZE } from "../../../../vfs/types.js"

const ZERO_PAGE = new Uint8Array(BLOCK_SIZE)

/**
 * File bytes as an immutable value. Pages that were never written read as zeros, so a file with a
 * large hole costs nothing and states can share pages.
 */
export class SparseBytes {
  static readonly EMPTY = new SparseBytes(0, new Map())

  constructor(
    readonly size: number,
    private readonly pages: ReadonlyMap<number, Uint8Array>,
  ) {}

  static of(bytes: Uint8Array): SparseBytes {
    return SparseBytes.EMPTY.write(0, bytes)
  }

  toBytes(): Uint8Array {
    const bytes = new Uint8Array(this.size)
    for (const [page, content] of this.pages) {
      const start = page * BLOCK_SIZE
      bytes.set(content.subarray(0, Math.max(0, this.size - start)), start)
    }
    return bytes
  }

  get pageNumbers(): readonly number[] {
    return Array.from(this.pages.keys())
  }

  write(offset: number, bytes: Uint8Array): SparseBytes {
    const pages = new Map(this.pages)
    let done = 0
    while (done < bytes.byteLength) {
      const page = Math.floor((offset + done) / BLOCK_SIZE)
      const start = (offset + done) % BLOCK_SIZE
      const count = Math.min(bytes.byteLength - done, BLOCK_SIZE - start)
      const next = new Uint8Array(this.pages.get(page) ?? ZERO_PAGE)
      next.set(bytes.subarray(done, done + count), start)
      pages.set(page, next)
      done += count
    }
    return new SparseBytes(Math.max(this.size, offset + bytes.byteLength), pages)
  }

  /** Bytes past a shorter size are gone: growing again reads zeros. */
  resize(size: number): SparseBytes {
    if (size >= this.size) return new SparseBytes(size, this.pages)
    const lastPage = Math.floor(size / BLOCK_SIZE)
    const pages = new Map<number, Uint8Array>()
    for (const [page, bytes] of this.pages) {
      if (page < lastPage) pages.set(page, bytes)
      if (page !== lastPage || size % BLOCK_SIZE === 0) continue
      const kept = new Uint8Array(BLOCK_SIZE)
      kept.set(bytes.subarray(0, size % BLOCK_SIZE))
      pages.set(page, kept)
    }
    return new SparseBytes(size, pages)
  }

  /** The first page that differs, or undefined for equal bytes. Sizes are compared elsewhere. */
  firstDifference(other: SparseBytes): number | undefined {
    const pages = Array.from(new Set(this.pageNumbers.concat(other.pageNumbers)))
    pages.sort((a, b) => a - b)
    return pages.find((page) => {
      const mine = this.pages.get(page) ?? ZERO_PAGE
      const theirs = other.pages.get(page) ?? ZERO_PAGE
      return mine !== theirs && !bytesEqual(mine, theirs)
    })
  }
}
