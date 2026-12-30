/** A runtime with the directories, devices and mounts of a real one, and no Worker: nothing but its files. */
import { diskLost, handlesOf } from "../../../audit/handles.ts"
import { watchesFor } from "../../../../../kernel/core-install.ts"
import type { FileWatches } from "../../../../../kernel/core.ts"
import { Pending } from "../../../../../kernel/late/pending.ts"
import type { ProgramRow } from "../../../../../kernel/late/start-names.ts"
import { installImage, loadImage, SystemImage } from "../../../../../kernel/late/system-image.ts"
import { formatInMemory } from "../../../../../kernel/page/memory-files.ts"
import { PageFiles } from "../../../../../kernel/page/page-files.ts"
import type { Life } from "../../../../../kernel/page/api/page.ts"
import { brokenTable } from "../../../../../kernel/page/own/broken-table.ts"
import { fillOnPage } from "../../../../../kernel/page/own/fill-on-page.ts"
import { FileInMemory } from "../../../../../store/disk/memory-file.ts"
import { openInMemory } from "../../../../../store/disk/volume.ts"
import type { Runtime, RuntimeOptions } from "../../../../../runtime.ts"
import { DISK_OWNER, PAGE_OWNER } from "../../../../../kernel/tables/layout.ts"
import { Head, PAGE } from "../../../../../kernel/tables/store.ts"
import { isDirty } from "../../../../../kernel/tables/disk.ts"
import { Kernel, type PageInRust } from "../../../core.ts"
import { type KernelLayout, kernelLayout } from "../../../../../kernel/tables/memory.ts"
import type { MemoryFile } from "../../../../store/memory-file.ts"
import { diskSide } from "../../../disk-side.ts"
import { NearDisk } from "../../../late/near-disk.ts"
import { Beside } from "../../beside.ts"
import { memoryFor, pageCore } from "../memory.ts"
import { startLater } from "../start-later.ts"

const SIZES = { pages: 1024, processes: 32 }

export const Disk = {
  /** Files are only in memory. */
  NONE: "none",
  /** It keeps in memory what fits. */
  CALM: "calm",
  /** It forgets what it can, so nearly every call has to wait for it. */
  FORGETFUL: "forgetful",
} as const
export type Disk = (typeof Disk)[keyof typeof Disk]

export interface Wanted {
  readonly disk?: Disk
  /** What the disk is kept in, when the test looks at it. */
  readonly file?: MemoryFile
  readonly pages?: number
  /** For how many files there is room. */
  readonly rows?: number
  readonly options?: RuntimeOptions
  /** The contents of `/bin/tool`, a program of the system image. */
  readonly tool?: Uint8Array<ArrayBuffer>
}
export interface FileRuntime {
  readonly runtime: Runtime
  readonly filesystem: Runtime["filesystem"]
  readonly life: Life | undefined
  /** The page's own, to look at. */
  readonly kernel: Kernel
  readonly files: PageFiles
  /** Other programs, and root. */
  readonly beside: Beside
  /** What the page asks for changes. */
  readonly watches: FileWatches
  /** Nothing when all of it is in TypeScript. */
  readonly core: PageInRust | undefined
  readonly image: SystemImage
  readonly memory: SharedArrayBuffer
  readonly at: KernelLayout
  /** How many files are open now, without what `beside` has. */
  readonly open: () => number
}

async function toolImage(tool: Uint8Array<ArrayBuffer> | undefined): Promise<SystemImage> {
  if (!tool) return new SystemImage({ entries: [], bytes: new SharedArrayBuffer(0) })
  const row: ProgramRow = { id: "tool", path: "/bin/tool", aliases: [] }
  return new SystemImage(await loadImage([row], () => Promise.resolve(tool)))
}
/** What a page without a volume has: its files may take `pages`, and a Worker, played here, keeps what has no room. Answers how to end it. */
function keepInMemory(memory: SharedArrayBuffer, at: KernelLayout, pages: number): () => void {
  formatInMemory(memory, at, pages)
  const { make, wakes } = diskSide(memory, at)
  const file = new FileInMemory()
  const disk = wakes(openInMemory(memory, at, DISK_OWNER + 1, file, pages, make))
  const w = new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT)
  let hasEnded = false
  const turn = (): void => {
    if (hasEnded) return
    disk.serveLoads()
    const isAsked = Atomics.load(w, Head.SYNC_WANT) !== Atomics.load(w, Head.SYNC_DONE)
    if (isAsked || w[Head.DIRTY_PAGE_COUNT]! > pages >> 2) disk.commit()
    while (disk.step());
    setTimeout(turn, 1).unref()
  }
  turn()
  return () => void (hasEnded = true)
}
interface DiskWanted extends Pick<Wanted, "file">, Required<Pick<Wanted, "disk" | "pages">> {
  /** How many pages all files in memory may have, when the test says it. */
  readonly budget: number | undefined
}
/** Begins the disk that a test wants, and answers how to end it. */
function startDisk(
  { memory, at }: Pick<FileRuntime, "memory" | "at">,
  { disk, file, pages, budget }: DiskWanted,
): () => void {
  if (disk === Disk.NONE) return keepInMemory(memory, at, budget ?? pages)
  const near = new NearDisk(memory, at, disk === Disk.FORGETFUL, file, budget)
  return () => near.end()
}
/** In pages, when the options have one. */
function budgetIn({ filesystemBudget }: RuntimeOptions): number | undefined {
  const bytes = filesystemBudget?.tmpfsBytes
  return bytes === undefined ? undefined : Math.floor(bytes / PAGE)
}
export async function fileRuntime({
  disk = Disk.NONE,
  file,
  pages = SIZES.pages,
  rows,
  options = {},
  tool,
}: Wanted = {}): Promise<FileRuntime> {
  const at = kernelLayout({ ...SIZES, pages, rows })
  const { memory, core: modules } = memoryFor(at)
  const endDisk = startDisk({ memory, at }, { disk, file, pages, budget: budgetIn(options) })
  const kernel = new Kernel(memory, at, PAGE_OWNER)
  const { runtime, life, lastCalls, supplies, resolve } = startLater(options)
  const core = pageCore(kernel, modules)
  const files = new PageFiles(memory, at, lastCalls, core?.files)
  const watches = watchesFor(kernel, files)
  // As in `System`: a page may not sleep, and it says which table is broken.
  kernel.mutex.mayPark = false
  kernel.broken.errorOf = brokenTable
  const image = await toolImage(tool)
  await installImage(files, image)
  const beside = new Beside(memory, at)
  const pending = new Pending(kernel, files, supplies, fillOnPage(files))
  resolve({
    kernel,
    files,
    core,
    image,
    watches: () => watches,
    bring: (...file) => pending.bringContents(...file),
    serveGraphics: () => {},
    dropGraphics: () => {},
    compileAhead: () => Promise.resolve(),
    placeCopies: () => {},
    offerBytes: () => () => Promise.resolve(),
    remember: () => {},
    packedProblem: () => undefined,
    openLanes: () => Promise.reject(new Error("no program can start here")),
    // As the disk's Worker, it goes on until everything is saved.
    stop: async () => {
      try {
        const isSaved = disk === Disk.NONE || (await saved(files))
        return isSaved || "The disk did not save the files."
      } finally {
        endDisk()
      }
    },
  })
  return {
    runtime,
    life,
    filesystem: runtime.filesystem,
    kernel,
    files,
    beside,
    core,
    watches,
    image,
    memory,
    at,
    open: () => handlesOf(files).length - beside.openFiles,
  }
}
/** As the disk Worker does at the end. */
async function saved(files: PageFiles): Promise<boolean> {
  files.askSync()
  while (isDirty(files.w) && !diskLost(files)) {
    files.mustBeWhole()
    await Bun.sleep(1)
  }
  return !isDirty(files.w)
}
/** The Linux number of the error that `work` ends with, or what it is instead. */
export async function errnoOf(work: Promise<unknown>): Promise<unknown> {
  try {
    return { answer: await work }
  } catch (error) {
    return error instanceof Error && "errno" in error ? error.errno : error
  }
}
