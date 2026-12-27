/**
 * A disk in the same thread as the programs, for tests under Bun. Nobody can sleep until it answers, because it only gets
 * its turn when the event loop does. It forgets as much as it can again and again, so programs always have to wait.
 */
import { execFileSync } from "node:child_process"
import {
  closeSync,
  ftruncateSync,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
  fstatSync,
  writeSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Kernel, DISK_OWNER, type KernelLayout, isDirty, Head, MEMORY_PAGES } from "../core.ts"
import type { SharedDisk } from "../../../store/disk/disk.ts"
import type { DiskFile } from "../../../store/disk/disk-file.ts"
import { openInMemory, openVolume } from "../../../store/disk/volume.ts"
import { formatInMemory } from "../../../kernel/page/memory-files.ts"

/** It forgets after this many answers, or a number between the two, so that every call gets on. */
const FORGETS_AFTER = [12, 60] as const
/** And after this many milliseconds without a question. */
const QUIET_MS = 4
/** `LAB_DISK` for one that forgets only what it must. */
const CALM = "calm"

/**
 * An open file that has no name any more, empty or a copy of the volume at `from`. The system frees it when the process ends,
 * however that happens. Nobody else could: `bun test` runs no `exit` handlers.
 */
function openNameless(from: string | undefined, folder: string): number {
  const directory = mkdtempSync(join(folder, "late-disk-"))
  const path = join(directory, "volume")
  try {
    if (from) execFileSync("cp", ["--reflink=auto", "--sparse=always", from, path])
    return openSync(path, from ? "r+" : "w+")
  } finally {
    rmSync(directory, { recursive: true })
  }
}
export class RealFile implements DiskFile {
  private readonly fd: number
  constructor(from?: string, folder = tmpdir()) {
    this.fd = openNameless(from, folder)
  }
  close(): void {
    closeSync(this.fd)
  }
  read(into: Uint8Array, { at }: { at: number }): number {
    return readSync(this.fd, into, 0, into.length, at)
  }
  write(from: Uint8Array, { at }: { at: number }): number {
    return writeSync(this.fd, from, 0, from.length, at)
  }
  /** Nobody pulls the plug here, and whatever was written is read back in any case. To wait for a real disk takes most of a test. */
  flush(): void {}
  truncate(size: number): void {
    ftruncateSync(this.fd, size)
  }
  getSize(): number {
    return fstatSync(this.fd).size
  }
}
/** What the test reaches behind the disk's back. */
interface Forgetful {
  readonly cache: { evict(page: number): void }
  readonly names: {
    makeRoom(rows: number, slots: number, keep: number): boolean
    readonly evicted: number
  }
}

export class NearDisk {
  readonly disk: SharedDisk
  private readonly w: Int32Array
  private left = 0
  private askedAt = 0
  private random = Number(process.env.SEED ?? 1)
  private hasEnded = false
  /** How often it forgot everything that it could. */
  forgot = 0
  constructor(
    memory: SharedArrayBuffer,
    private readonly at: KernelLayout,
    private readonly forgets = true,
    file: DiskFile = new RealFile(process.env.LAB_VOLUME),
    /** All files in memory together may have so many pages. */
    memoryPages = MEMORY_PAGES,
    /** Nothing is saved, as on a page without storage. */
    isInMemory = false,
  ) {
    this.w = new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT)
    const owner = DISK_OWNER + 1
    if (isInMemory) formatInMemory(memory, at, memoryPages)
    this.disk = isInMemory
      ? openInMemory(memory, at, owner, file, memoryPages)
      : openVolume(memory, at, owner, file, memoryPages)
    const kernel = new Kernel(memory, at, DISK_OWNER)
    this.disk.onAnswered = () => kernel.wakeDiskWaiters()
    this.disk.lock.onDropped = kernel.mutex.onDropped
    this.left = this.draw()
    this.turn()
  }
  private draw(): number {
    this.random = (Math.imul(this.random, 1_103_515_245) + 12_345) & 0x7fffffff
    const [least, most] = FORGETS_AFTER
    return least + ((this.random >> 8) % (most - least))
  }
  /** It answers nobody any more. Without this it goes on beside all later tests of the process. */
  end(): void {
    this.hasEnded = true
  }
  private readonly turn = (): void => {
    if (this.hasEnded) return
    const isAsked =
      this.serve() || Atomics.load(this.w, Head.SYNC_WANT) !== Atomics.load(this.w, Head.SYNC_DONE)
    if (Atomics.load(this.w, Head.SYNC_WANT) !== Atomics.load(this.w, Head.SYNC_DONE))
      this.disk.commit()
    if (isAsked) this.askedAt = performance.now()
    if (this.forgets && (this.left <= 0 || performance.now() - this.askedAt > QUIET_MS))
      this.forget()
    if (isAsked) setImmediate(this.turn)
    else setTimeout(this.turn, 1).unref()
  }
  private serve(): boolean {
    const served = this.disk.serveLoads()
    if (served) this.left--
    return served
  }
  /** Save everything and drop all pages and names that nobody has in use. */
  forget(): void {
    const { disk, at, w } = this
    this.left = this.draw()
    this.askedAt = performance.now()
    this.forgot++
    if (isDirty(w)) disk.commit()
    while (disk.step());
    const { cache, names } = disk as unknown as Forgetful
    // The first time takes away the second chance.
    for (let time = 0; time < 2; time++)
      disk.locked(() => {
        for (let page = 1; page < w[Head.PAGE_HIGH]!; page++) cache.evict(page)
      })
    names.makeRoom(at.inodes, at.dentries, 0)
  }
}
/** The one that programs run on when `LAB_DISK` is set. */
export let nearDisk: NearDisk | undefined
export async function openNear(memory: SharedArrayBuffer, at: KernelLayout): Promise<void> {
  nearDisk = new NearDisk(memory, at, process.env.LAB_DISK !== CALM)
}
