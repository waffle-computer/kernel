/** The kernel's tables with files and nothing else, and a disk in the same thread. There is no Worker, so there are no programs. */
import { diskStart } from "../kernel/core/disk/parts.ts"
import { ListsInRust } from "../kernel/core/lists-in-rust.ts"
import { Making } from "../kernel/core/making.ts"
import { PageInRust, PageOwner } from "../kernel/core/page-in-rust.ts"
import { newTables, tableBytes, type Tables } from "../kernel/core/tables.ts"
import { type CoreModules, formatFiles, wordsOf } from "../kernel/core.ts"
import { imageBytes, loadImage, SystemImage } from "../kernel/late/system-image.ts"
import type { Life, Machine } from "../kernel/page/api/page.ts"
import { Undertaker } from "../kernel/page/burial.ts"
import { brokenTable } from "../kernel/page/own/broken-table.ts"
import { failure } from "../kernel/page/own/files/steps.ts"
import { fillOnPage } from "../kernel/page/own/fill-on-page.ts"
import { PageFiles } from "../kernel/page/page-files.ts"
import { Errno as StoreErrno } from "../kernel/tables/files.ts"
import { DISK_OWNER, USER } from "../kernel/tables/layout.ts"
import { type KernelLayout, kernelLayout } from "../kernel/tables/memory.ts"
import { Durable, DiskState, Head, MEMORY_PAGES, PAGE } from "../kernel/tables/store.ts"
import { PAGE_BYTES } from "../memory/wasm-pages.ts"
import type { SharedDisk } from "../store/disk/disk.ts"
import type { DiskFile } from "../store/disk/disk-file.ts"
import { openVolume } from "../store/disk/volume.ts"

export type FilesystemLife = Pick<Life, "memory" | "lastCalls">
export type CompiledCore = Omit<CoreModules, keyof Tables>

const FEWEST_PAGES = 512
/** A file of some size has pages that say where its contents are. */
const PAGES_PER_MAP = 256
const NO_PROGRAMS = { processes: 32, pipes: 16, blocks: 32 }
/** A volume's file grows in steps of this size at least. */
const GROWTH = 1024 * 1024

const noProgram = (): Promise<never> => Promise.reject(new Error("no program can start here"))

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
  private readonly running: Promise<void>
  constructor(
    private readonly w: Int32Array,
    private readonly disk: SharedDisk,
    undertaker: Undertaker,
  ) {
    this.running = this.run().catch(() => undertaker.loseDisk(DISK_OWNER))
  }

  private async run(): Promise<void> {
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
  stop(): Promise<void> {
    this.isOver = true
    Atomics.add(this.w, Head.DISK_WAKE, 1)
    Atomics.notify(this.w, Head.DISK_WAKE)
    return this.running
  }
}

/** `maxBytes` is what files in memory may take. With a disk they may take what the computer has. */
export async function memoryMachine(
  isOnDisk: boolean,
  maxBytes: number,
  { memory: counted, lastCalls }: FilesystemLife,
  compiled: CompiledCore,
): Promise<Machine> {
  const most = Math.floor(maxBytes / PAGE)
  const pages = Math.max(FEWEST_PAGES, most + Math.ceil(most / PAGES_PER_MAP))
  const at = kernelLayout({ ...NO_PROGRAMS, pages })
  const areas = { workers: 0, hasDisk: isOnDisk }
  let disk: DiskTurns | undefined
  const stop = async (): Promise<true> => {
    try {
      await disk?.stop()
      return true
    } finally {
      counted.end()
    }
  }
  try {
    counted.addWasm(tableBytes(at, areas) / PAGE_BYTES)
    const image = await loadImage([], noProgram)
    counted.add(imageBytes(image))
    const modules = { ...compiled, ...newTables(at, areas) }
    const kernel = pageOn(modules, at)
    const volume = isOnDisk ? diskIn(modules, at) : undefined
    if (!volume) formatFor(kernel.memory, at, most)
    const { page: core } = kernel
    const files = new PageFiles(core.files, lastCalls)
    if (volume) disk = new DiskTurns(files.w, volume, new Undertaker(kernel))
    await giveRoot(core, files)
    const fill = fillOnPage(files)
    return {
      kernel,
      files,
      core,
      image: new SystemImage(image),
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
      openLanes: noProgram,
      stop,
    }
  } catch (error) {
    await stop()
    throw error
  }
}

/** Throws a `LinkError` when the module is from another build. Any other reason comes with the first call that needs the core. */
function pageOn(modules: CoreModules, at: KernelLayout) {
  const kernel = new PageOwner(
    wordsOf(modules),
    at,
    undefined,
    (owner) => new PageInRust(owner, modules, () => {}),
  )
  kernel.broken.errorOf = brokenTable
  kernel.page.makeReady()
  return kernel
}
async function giveRoot(core: PageInRust, files: PageFiles): Promise<void> {
  const owner = { uid: USER, gid: USER }
  const order = { kind: Making.ATTRIBUTES, path: "/", owner } as const
  const refused = await new ListsInRust(core).make(files, [order])
  if (refused) throw failure(-refused.errno, refused.path)
}
/** A small budget has fewer pages than the smallest store. The first ones are nobody's then. */
function formatFor(memory: SharedArrayBuffer, at: KernelLayout, most: number): void {
  formatFiles(memory, at, Durable.NO)
  if (at.pages > FEWEST_PAGES || most >= FEWEST_PAGES) return
  const w = new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT)
  w[Head.PAGE_HIGH] = at.pages - most
}
/** An instance of its own, as the disk Worker of a page has it. */
function diskIn(core: CoreModules, at: KernelLayout): SharedDisk {
  const memory = wordsOf(core)
  const { begin } = diskStart({ memory, at, core })
  const { make, answered } = begin()
  const file = new MemoryFile()
  const disk = openVolume(memory, at, file, MEMORY_PAGES, undefined, make)
  disk.onAnswered = answered
  return disk
}
