import { bytesEqual } from "../bytes.js"
import { OPEN_INTENT_BYTES, OPEN_INTENT_OFFSET } from "./format.js"
import { domErrorName } from "./storage-availability.js"

/** The DOM errors reading a file through its handle raises once nothing is at its path. */
const MISSING_ENTRY: ReadonlySet<string | undefined> = new Set([
  "NotFoundError",
  "TypeMismatchError",
])

/** Every byte a volume's `meta` holds: two superblock slots and the open-intent token. */
const META_BYTES = OPEN_INTENT_OFFSET + OPEN_INTENT_BYTES

/** The reads of a `meta` sync handle the image starts from. */
interface MetaReader {
  getSize(): number
  read(buffer: Uint8Array, options: { at: number }): number
}

/**
 * The bytes this volume holds in its `meta`, kept in memory: what it read at open, with every
 * write it has made since. The file a `meta` handle reaches now is the volume's own only while
 * it holds exactly these bytes, so a `meta` removed and created again, restored from a backup or
 * left empty differs from it even where `isSameEntry` compares paths and calls them equal.
 */
export class MetaImage {
  private constructor(
    private bytes: Uint8Array,
    private size: number,
  ) {}

  /** The image of the `meta` file `handle` holds open now. */
  static read(handle: MetaReader): MetaImage {
    const size = handle.getSize()
    const bytes = new Uint8Array(Math.min(size, META_BYTES))
    const read = handle.read(bytes, { at: 0 })
    if (read !== bytes.byteLength) throw new Error(`Short meta read (${read}/${bytes.byteLength})`)
    return new MetaImage(bytes, size)
  }

  /** Record `written` bytes of `data` that a write at `at` put in `meta`. */
  wrote(data: Uint8Array, at: number, written: number): void {
    if (written <= 0) return
    this.size = Math.max(this.size, at + written)
    const end = Math.min(this.size, META_BYTES)
    if (end > this.bytes.byteLength) {
      const grown = new Uint8Array(end)
      grown.set(this.bytes)
      this.bytes = grown
    }
    const kept = Math.min(written, end - at)
    if (kept > 0) this.bytes.set(data.subarray(0, kept), at)
  }

  /**
   * Whether the `meta` that `file` reaches now is anything but the volume's own: nothing is at
   * its path, or the file there differs from the image in size or in any byte. Every other
   * failure to read it is rethrown.
   */
  async movedFrom(file: Pick<FileSystemFileHandle, "getFile">): Promise<boolean> {
    try {
      const found = await file.getFile()
      if (found.size !== this.size) return true
      const bytes = await found.slice(0, this.bytes.byteLength).arrayBuffer()
      return !bytesEqual(new Uint8Array(bytes), this.bytes)
    } catch (error) {
      if (MISSING_ENTRY.has(domErrorName(error))) return true
      throw error
    }
  }
}
