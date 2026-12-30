/** The kernel's tables with files and nothing else, and a disk in the same thread. There is no Worker, so there are no programs. */
import { fillOnPage } from "../kernel/page/own/fill-on-page.ts"
import { SystemImage } from "../kernel/late/system-image.ts"
import type { Machine } from "../kernel/page/api/page.ts"
import type { LastCalls } from "../kernel/page/own/last-calls.ts"
import { PageFiles } from "../kernel/page/page-files.ts"
import { addedTo } from "../kernel/core-install.ts"
import { Durable, DiskState, Head, MEMORY_PAGES, PAGE } from "../kernel/tables/store.ts"
import { formatFiles, Kernel, newMemory } from "../kernel/core.ts"
import { DISK_OWNER, PAGE_OWNER, USER } from "../kernel/tables/layout.ts"
import { type KernelLayout, kernelLayout } from "../kernel/tables/memory.ts"
import { ROOT_INO, Errno as StoreErrno } from "../kernel/tables/files.ts"
import type { SharedDisk } from "../store/disk/disk.ts"
import type { DiskFile } from "../store/disk/disk-file.ts"
import { openVolume } from "../store/disk/volume.ts"

const FEWEST_PAGES = 512
/** A file of some size has pages that say where its contents are. */
const PAGES_PER_MAP = 256
const NO_PROGRAMS = { processes: 32, pipes: 16, blocks: 32 }
/** A volume's file grows in steps of this size at least. */
const GROWTH = 1024 * 1024

/** The bytes of a volume, which go with the page. Nothing here can fail or get lost. */
class MemoryFile implements DiskFile {
  private bytes = new Uint8Array(0)
  private size = 0

  read(into: Uint8Array, { at }: { at: number }): number {
    const part = this.bytes.subarray(at, Math.min(this.size, at + into.length))
    into.set(part)
    return part.length
  }
  write(from: Uint8Array, { at }: { at: number }): number {
    if (at + from.length > this.size) this.truncate(at + from.length)
    this.bytes.set(from, at)
    return from.length
  }
  truncate(size: number): void {
    // What is cut off reads as zeros when the file gets longer again.
    this.bytes.fill(0, size, this.size)
    this.size = size
    if (size <= this.bytes.length) return
    const grown = new Uint8Array(Math.max(size, this.bytes.length * 2, GROWTH))
    grown.set(this.bytes)
    this.bytes = grown
  }
  getSize(): number {
    return this.size
  }
  flush(): void {}
  close(): void {}
}

/** Does the disk Worker's part whenever the page asks for something, and only then. */
class DiskTurns {
  private isOver = false
  constructor(
    private readonly w: Int32Array,
    private readonly disk: SharedDisk,
  ) {}

  async run(): Promise<void> {
    const { w, disk } = this
    while (!this.isOver) {
      const wake = Atomics.load(w, Head.DISK_WAKE)
      Atomics.store(w, Head.DISK_IDLE, DiskState.GATHERING)
      disk.serveLoads()
      const isAsked = Atomics.load(w, Head.SYNC_WANT) !== Atomics.load(w, Head.SYNC_DONE)
      if (isAsked || w[Head.DIRTY_PAGE_COUNT]! > disk.at.pages >> 2) disk.commit()
      while (disk.step());
      await Atomics.waitAsync(w, Head.DISK_WAKE, wake).value
    }
  }
  /** Lets go of the tables too. */
  stop(): void {
    this.isOver = true
    Atomics.add(this.w, Head.DISK_WAKE, 1)
    Atomics.notify(this.w, Head.DISK_WAKE)
  }
}

/** `maxBytes` is what files in memory may take. With a disk they may take what the computer has. */
export function memoryMachine(isOnDisk: boolean, maxBytes: number, lastCalls: LastCalls): Machine {
  const most = Math.floor(maxBytes / PAGE)
  const pages = Math.max(FEWEST_PAGES, most + Math.ceil(most / PAGES_PER_MAP))
  const at = kernelLayout({ ...NO_PROGRAMS, pages })
  const memory = newMemory(at)
  const disk = isOnDisk ? diskIn(memory, at) : undefined
  if (!disk) formatFor(memory, at, most)
  const kernel = new Kernel(memory, at, PAGE_OWNER)
  const files = new PageFiles(memory, at, lastCalls)
  files.actFor(0, 0)
  files.chown(ROOT_INO, "/", USER, USER)
  const fill = fillOnPage(files)
  void disk?.run()
  return {
    kernel,
    files,
    image: new SystemImage({ entries: [], bytes: new SharedArrayBuffer(0) }),
    watches: () => addedTo(kernel).watches,
    serveGraphics: () => {},
    dropGraphics: () => {},
    // The folder holds the file through this call. There is no supplier for a file without staged bytes.
    bring: (row, source, _signal, given) =>
      given ? fill(row, source, given.bytes) : Promise.resolve(-StoreErrno.IO),
    compileAhead: () => Promise.resolve(),
    placeCopies: () => {},
    offerBytes: () => () => Promise.resolve(),
    remember: () => {},
    packedProblem: () => undefined,
    openLanes: () => Promise.reject(new Error("no program can start here")),
    stop: () => {
      disk?.stop()
      return Promise.resolve(true)
    },
  }
}
/** A small budget has fewer pages than the smallest store. The first ones are nobody's then. */
function formatFor(memory: SharedArrayBuffer, at: KernelLayout, most: number): void {
  formatFiles(memory, at, Durable.NO)
  if (at.pages > FEWEST_PAGES || most >= FEWEST_PAGES) return
  const w = new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT)
  w[Head.PAGE_HIGH] = at.pages - most
}
function diskIn(memory: SharedArrayBuffer, at: KernelLayout): DiskTurns {
  const disk = openVolume(memory, at, DISK_OWNER + 1, new MemoryFile(), MEMORY_PAGES)
  const kernel = new Kernel(memory, at, DISK_OWNER)
  disk.onAnswered = () => kernel.wakeDiskWaiters()
  return new DiskTurns(new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT), disk)
}
