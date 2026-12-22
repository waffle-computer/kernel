import { bytesToKey, concatBytes } from "../../../../vfs/bytes.js"
import { CorruptDiskError } from "../../../../vfs/diskfs/format.js"
import { Errno, isVfsErrnoError } from "../../../../vfs/errno.js"
import {
  BLOCK_SIZE,
  ROOT_CALLER,
  type ContentRoot,
  type DirectoryEntry,
  type InodeId,
} from "../../../../vfs/types.js"
import { readEntries } from "./driver-tree.js"
import { reasonOf } from "./image-walk.js"
import type { VolumeModel } from "./model.js"
import { DiskProperty } from "./properties.js"
import type { RecordedVolume } from "./recorded-volume.js"
import { SparseBytes } from "./sparse-bytes.js"

/** Enough for every file but the few that hold a hole or a whole stage. */
const READ_BYTES = 8 * BLOCK_SIZE

interface PinnedFile {
  readonly root: ContentRoot
  /** What the file may have held when it was pinned. Every read leaves fewer. */
  contents: readonly SparseBytes[]
}

/** Counts the requests that failed on purpose. Such a failure excuses an error of the volume. */
export interface FaultCount {
  readonly injected: number
}

/**
 * Reads that run beside changes. Whatever overlaps, a read shows the volume as it was at one moment
 * between its start and its end, and a pinned file never changes.
 */
export class LiveReads {
  private readonly pins: PinnedFile[] = []

  constructor(
    private readonly volume: RecordedVolume,
    private readonly faults: FaultCount,
  ) {}

  get pinned(): number {
    return this.pins.length
  }

  async readFile(ino: InodeId): Promise<void> {
    const { driver } = this.volume
    const seen = await this.during(async () => {
      const bytes = new Uint8Array(READ_BYTES)
      const count = await driver.readRange(ROOT_CALLER, ino, 0n, bytes)
      return SparseBytes.of(bytes.subarray(0, count))
    })
    if (!seen) return
    const expected = seen.states.map((state) => state.contentOf(ino))
    // A file whose creation is not answered yet, or that is gone, has nothing to compare with.
    if (!expected.every((content) => content !== undefined)) return
    if (seen.error !== undefined) {
      this.report(`reading inode ${ino} failed: ${seen.error}`)
      return
    }
    const start = expected.map((content) => content.resize(Math.min(content.size, READ_BYTES)))
    if (start.some((content) => isSame(content, seen.value))) return
    this.report(`a read of inode ${ino} showed bytes it never held`)
  }

  async listDirectory(ino: InodeId): Promise<void> {
    const seen = await this.during(() => readEntries(this.volume.driver, ino))
    if (!seen) return
    const expected = seen.states.map((state) => state.entriesOf(ino))
    if (!expected.every((entries) => entries !== undefined)) return
    if (seen.error !== undefined) {
      this.report(`listing inode ${ino} failed: ${seen.error}`)
      return
    }
    if (expected.some((entries) => isListing(entries, seen.value))) return
    const names = seen.value.map((entry) => `${bytesToKey(entry.name)}=${entry.ino}`)
    this.report(`a listing of inode ${ino} showed names it never held: ${names.join(" ")}`)
  }

  /** Keep the content a file has now, whatever happens to the file. */
  async pin(ino: InodeId): Promise<void> {
    const seen = await this.during(() => this.volume.driver.captureRevision(ROOT_CALLER, ino))
    if (!seen || seen.error !== undefined) return
    const root = seen.value
    const contents = seen.states.flatMap((state) => state.contentOf(ino) ?? [])
    if (contents.length < seen.states.length) return this.volume.driver.releaseRevision(root)
    this.pins.push({ root, contents })
  }

  async readPinned(index: number): Promise<void> {
    const pin = this.pins[index]!
    const { root } = pin
    const pages = Math.ceil(Math.min(Number(root.size), READ_BYTES) / BLOCK_SIZE)
    if (pages === 0) return
    const { injected } = this.faults
    let bytes: Uint8Array
    try {
      bytes = concatBytes(await this.volume.driver.readPages(root, 0n, pages))
    } catch (error) {
      if (this.faults.injected === injected && !this.volume.driver.isFaulted) {
        this.report(`reading a pinned revision of inode ${root.inode} failed: ${reasonOf(error)}`)
      }
      return
    }
    const size = Math.min(Number(root.size), READ_BYTES)
    const read = SparseBytes.of(bytes.subarray(0, size))
    const matching = pin.contents.filter(
      (content) => content.size === Number(root.size) && isSame(content.resize(size), read),
    )
    if (matching.length === 0) this.report(`a pinned revision of inode ${root.inode} changed`)
    else pin.contents = matching
  }

  async readAllPinned(): Promise<void> {
    for (const index of this.pins.keys()) await this.readPinned(index)
  }

  /** Reads of it that are still under way have to finish. */
  unpin(index: number): void {
    const [pin] = this.pins.splice(index, 1)
    if (pin) this.volume.driver.releaseRevision(pin.root)
  }

  unpinAll(): void {
    while (this.pins.length > 0) this.unpin(0)
  }

  /**
   * Run `read`, and answer every state the volume was in meanwhile. Undefined when an injected
   * fault or the rollback after it leaves nothing to compare with.
   */
  private async during<T>(read: () => Promise<T>): Promise<Observed<T> | undefined> {
    const { driver, history } = this.volume
    if (driver.isFaulted) return undefined
    const from = history.highestAnswered
    const { injected } = this.faults
    let outcome: Pick<Observed<T>, "value" | "error">
    try {
      outcome = { value: await read() }
    } catch (error) {
      if (!isVfsErrnoError(error)) throw error
      const isRefusal = error.errno !== Errno.EIO && error.errno !== Errno.ENOENT
      if (isRefusal && !(error instanceof CorruptDiskError)) return undefined
      outcome = { value: undefined as T, error: reasonOf(error) }
    }
    if (driver.isFaulted || (outcome.error !== undefined && this.faults.injected !== injected)) {
      return undefined
    }
    const states = history.statesBetween(from, driver.currentMutationSeq())
    return states.length > 0 ? { ...outcome, states } : undefined
  }

  private report(detail: string): void {
    this.volume.history.report(DiskProperty.LIVE_READS, detail)
  }
}

interface Observed<T> {
  readonly value: T
  readonly error?: string
  readonly states: readonly VolumeModel[]
}

function isSame(expected: SparseBytes, actual: SparseBytes): boolean {
  return expected.size === actual.size && expected.firstDifference(actual) === undefined
}

/** A name whose inode number was never answered matches any. */
function isListing(
  expected: ReadonlyMap<string, bigint | undefined>,
  listed: readonly DirectoryEntry[],
): boolean {
  if (expected.size !== listed.length) return false
  return listed.every(({ name, ino }) => {
    const key = bytesToKey(name)
    return expected.has(key) && (expected.get(key) ?? ino) === ino
  })
}
