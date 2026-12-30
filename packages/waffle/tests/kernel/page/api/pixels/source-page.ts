/** A real page on real tables, without Workers. Programs beside it write, map, cut and unlink the files that it reads. */
import { handlesOf } from "../../../audit/handles.ts"
import { watchesFor } from "../../../../../kernel/core-install.ts"
import type { PageInRust } from "../../../../../kernel/core.ts"
import { Pending } from "../../../../../kernel/late/pending.ts"
import { installImage, SystemImage } from "../../../../../kernel/late/system-image.ts"
import { readLife } from "../../../../../kernel/page/api/life/options.ts"
import { live } from "../../../../../kernel/page/api/life/run.ts"
import type { Machine, Page } from "../../../../../kernel/page/api/page.ts"
import { PixelReads } from "../../../../../kernel/page/api/pixels/handles.ts"
import { openPixelFile } from "../../../../../kernel/page/api/pixels/source.ts"
import { Undertaker } from "../../../../../kernel/page/burial.ts"
import { brokenTable } from "../../../../../kernel/page/own/broken-table.ts"
import { fillOnPage } from "../../../../../kernel/page/own/fill-on-page.ts"
import type { Supplies } from "../../../../../kernel/page/own/supplies.ts"
import { PageFiles } from "../../../../../kernel/page/page-files.ts"
import { PageBuffers } from "../../../../../kernel/shared-memory/delivery/page.ts"
import { serveFiles } from "../../../../../kernel/shared-memory/files/page.ts"
import { bytes, declareSharedMemoryPlatform } from "../../../../../memory/platform.ts"
import { SharedMemoryLedger } from "../../../../../memory/reservations.ts"
import {
  DISK_OWNER,
  Durable,
  F,
  formatFiles,
  Kernel,
  kernelLayout,
  MAX_FILES,
  PAGE_OWNER,
  SOURCE_WORDS,
} from "../../../core.ts"
import { LockKeeper } from "../../../lock-keeper.ts"
import { whoWaits } from "../../../who-waits.ts"
import { NearDisk } from "../../../late/near-disk.ts"
import { Beside, patiently } from "../../beside.ts"
import { memoryFor, pageCore } from "../memory.ts"
import { NO_END } from "../start-later.ts"
import { Mapper } from "./mapper.ts"

const SIZES = { pages: 1024, processes: 32 }
/** Nobody else is this Worker. */
const KEEPER = 0
const BUDGET = bytes(2 ** 20)
/** The image's own volumes are in memory. On a page with a disk this directory is saved. */
export const SAVED = "/saved"
export const TOOL = "/bin/tool"

export interface Wanted {
  readonly hasDisk?: boolean
  /** The contents of `TOOL`, which is installed and not in the store yet. */
  readonly tool?: Uint8Array<ArrayBuffer>
}

interface Watch {
  /** Before every store and atomic access that the page makes in the core, where the build stops there. */
  onStep?: (() => void) | undefined
}

function tablesOf(hasDisk: boolean) {
  const at = kernelLayout(SIZES)
  const { memory, core: modules } = memoryFor(at)
  // It forgets only when the test says so.
  const disk = hasDisk ? new NearDisk(memory, at, false) : undefined
  if (!disk) formatFiles(memory, at, Durable.NO)
  const kernel = new Kernel(memory, at, PAGE_OWNER)
  const watch: Watch = {}
  const core = pageCore(kernel, modules, () => watch.onStep?.())
  if (!core) throw new Error("only the core in Rust has files that pixels are read from")
  const files = new PageFiles(memory, at, NO_END, core.files)
  // As in `System`: a page may not sleep, and it says which table is broken.
  kernel.mutex.mayPark = false
  kernel.broken.errorOf = brokenTable
  const lock = new LockKeeper(kernel, KEEPER)
  return { kernel, core, files, disk, watch, lock, beside: new Beside(memory, at) }
}
type Tables = ReturnType<typeof tablesOf>

function machineOf({ kernel, core, files, disk }: Tables, image: SystemImage, supplies: Supplies) {
  const pending = new Pending(kernel, files, supplies, fillOnPage(files))
  const watches = watchesFor(kernel, files)
  const machine: Machine = {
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
    remember: () => {},
    packedProblem: () => undefined,
    openLanes: () => Promise.reject(new Error("no program can start here")),
    stop: async () => {
      disk?.end()
      return true
    },
  }
  return machine
}
function imageWith(tool: Wanted["tool"]): SystemImage {
  if (!tool) return new SystemImage({ entries: [], bytes: new SharedArrayBuffer(0) })
  const bytes = new SharedArrayBuffer(tool.length)
  new Uint8Array(bytes).set(tool)
  // The programs beside the page know it by this, see `world.ts`.
  const source = new Int32Array(SOURCE_WORDS).fill(1)
  const entry = { name: "tool", source, paths: [TOOL], at: 0, size: tool.length }
  return new SystemImage({ entries: [entry], bytes })
}
/** The page delivers the memory of mapped parts to itself and to the Worker of `mapper`. */
function mapperFor(core: PageInRust, beside: Beside): Mapper {
  const platform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: BUDGET,
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: false },
  })
  const mapper = new Mapper(beside)
  const { recipient } = mapper
  const buffers = new PageBuffers(core, new SharedMemoryLedger(platform).openRuntime(platform), {
    all: () => (mapper.isGone ? [] : [recipient]),
    current: (target) => target === recipient && !mapper.isGone,
    wake() {},
    failed: (error) => mapper.errors.push(error),
  })
  mapper.serve(buffers)
  serveFiles(core, buffers, () => (_caller, _part, buffer, brings) => ({
    buffer,
    brings,
    raise() {
      throw new Error("a read has published something")
    },
  }))
  return mapper
}

export class SourcePage {
  readonly pixels: PixelReads
  readonly mapper: Mapper
  private readonly undertaker: Undertaker
  constructor(
    readonly page: Page,
    readonly end: () => Promise<void>,
    private readonly tables: Tables,
  ) {
    const { core, beside, kernel, files } = tables
    this.pixels = new PixelReads(page.ending, (path, signal) => openPixelFile(page, path, signal))
    this.mapper = mapperFor(core, beside)
    this.undertaker = new Undertaker(kernel, files)
  }
  get beside(): Beside {
    return this.tables.beside
  }
  get watch(): Watch {
    return this.tables.watch
  }
  /** Another Worker that can have the lock of the tables. */
  get lock(): LockKeeper {
    return this.tables.lock
  }
  /** All that anybody has open or waits for: each descriptor, how often each open file is in use, and who sleeps on which list. */
  get everythingOpen(): readonly string[] {
    const { kernel } = this.tables
    const lines: string[] = []
    for (let slot = 0; slot < SIZES.processes; slot++)
      for (let fd = 0; fd < kernel.fdHigh(slot); fd++)
        if (kernel.file(slot, fd) >= 0) lines.push(`${slot} has ${fd}: ${kernel.file(slot, fd)}`)
    for (let file = 0; file < MAX_FILES; file++) {
      const uses = kernel.fileWord(file, F.Refs)
      if (uses !== 0) lines.push(`${file}: ${uses} uses`)
    }
    return lines.concat(`${this.handles} handles`, whoWaits(kernel))
  }
  /** How many files are open, by the page or by programs. Processes that share an open file count as one. */
  get handles(): number {
    return handlesOf(this.tables.files).length
  }
  /** What nobody has open is only on the disk now. */
  forget(): void {
    this.disk.forget()
  }
  /** The disk answers nobody any more, as when its Worker has just ended. */
  stopDisk(): void {
    this.disk.end()
  }
  loseDisk(): Promise<void> {
    return this.undertaker.loseDisk(DISK_OWNER)
  }
  /** The Worker of the programs beside the page has ended without a warning. */
  async loseWorker(): Promise<void> {
    this.mapper.end()
    const { number } = this.mapper.recipient
    await this.undertaker.find({ number, gone: Promise.resolve() })
  }
  private get disk(): NearDisk {
    const { disk } = this.tables
    if (!disk) throw new Error("this page has no disk")
    return disk
  }
}
export async function sourcePage({ hasDisk = false, tool }: Wanted = {}): Promise<SourcePage> {
  const tables = tablesOf(hasDisk)
  const image = imageWith(tool)
  await installImage(tables.files, image)
  const { page, api } = live({}, readLife({}), {
    start: async (_options, _onError, _life, supplies) => machineOf(tables, image, supplies),
    view: undefined,
    onError: () => {},
    leavePage: () => {},
  })
  const source = new SourcePage(page, api.dispose, tables)
  try {
    await page.started
    await patiently(() => source.beside.root.mkdir(SAVED, 0o777))
    return source
  } catch (error) {
    await api.dispose()
    throw error
  }
}
/** A file that every program may use. */
export const put = ({ beside }: SourcePage, path: string, bytes: Uint8Array): Promise<void> =>
  patiently(() => beside.root.put(path, bytes, 0o666))
export const errorOf = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => "it worked",
    (error: unknown) => error,
  )
