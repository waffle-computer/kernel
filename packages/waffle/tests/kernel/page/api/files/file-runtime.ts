/** A runtime with the directories, devices and mounts of a real one, and no Worker: nothing but its files. */
import { addedTo } from "../../../../../kernel/core-install.ts"
import {
  installImage,
  loadImage,
  type ProgramRow,
  SystemImage,
} from "../../../../../kernel/late/system-image.ts"
import type { KernelRuntime } from "../../../../../kernel/page/api/page.ts"
import { createRuntime } from "../../../../../kernel/page/api/start.ts"
import type { RuntimeOptions } from "../../../../../runtime.ts"
import {
  Files,
  isDirty,
  Kernel,
  type KernelLayout,
  kernelLayout,
  newMemory,
  PAGE_OWNER,
  SharedStore,
} from "../../../core.ts"
import { NearDisk } from "../../../late/near-disk.ts"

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
  readonly pages?: number
  readonly options?: RuntimeOptions
  /** The contents of `/bin/tool`, a program of the system image. */
  readonly tool?: Uint8Array<ArrayBuffer>
  /** Everything is there, and the page has not made a call yet. */
  readonly beside?: (memory: SharedArrayBuffer, at: KernelLayout) => Promise<void>
}
export interface FileRuntime {
  readonly runtime: KernelRuntime
  readonly filesystem: KernelRuntime["filesystem"]
  /** The page's own, to look at. */
  readonly files: Files
  /** As a program has them. */
  readonly others: Files
  /** Rows of files that are open now. */
  readonly open: () => number
}

async function toolImage(tool: Uint8Array<ArrayBuffer> | undefined): Promise<SystemImage> {
  if (!tool) return new SystemImage({ entries: [], bytes: new SharedArrayBuffer(0) })
  const row: ProgramRow = { id: "tool", path: "/bin/tool", aliases: [] }
  return new SystemImage(await loadImage([row], () => Promise.resolve(tool)))
}
export async function fileRuntime({
  disk = Disk.NONE,
  pages = SIZES.pages,
  options = {},
  tool,
  beside,
}: Wanted = {}): Promise<FileRuntime> {
  const at = kernelLayout({ ...SIZES, pages })
  const memory = newMemory(at)
  if (disk === Disk.NONE) SharedStore.format(memory, at, false)
  else new NearDisk(memory, at, disk === Disk.FORGETFUL)
  const kernel = new Kernel(memory, at, PAGE_OWNER)
  const files = new Files(memory, at, PAGE_OWNER + 1)
  files.lock.mayPark = kernel.mutex.mayPark = false
  const image = await toolImage(tool)
  await installImage(files, image)
  const others = new Files(memory, at, PAGE_OWNER + 2)
  others.lock.mayPark = false
  const runtime = createRuntime(options, async () => {
    await beside?.(memory, at)
    return {
      kernel,
      files,
      image,
      watches: () => addedTo(kernel).watches,
      prepare: () => Promise.resolve(),
      stop: () => Promise.resolve(!isDirty(files.w)),
    }
  })
  return {
    runtime,
    filesystem: runtime.filesystem,
    files,
    others,
    open: () => files.handles().length,
  }
}
/** The Linux number of the error that `work` ends with, or what it is instead. */
export async function errnoOf(work: Promise<unknown>): Promise<unknown> {
  try {
    return { answer: await work }
  } catch (error) {
    return error instanceof Error && "errno" in error ? error.errno : error
  }
}
