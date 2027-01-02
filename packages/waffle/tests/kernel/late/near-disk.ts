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
import { diskSide } from "../disk-side.ts"
import { ofWorker } from "../page/hidden-page.ts"
import { G } from "../../../kernel/tables/layout.ts"
import type { KernelLayout } from "../../../kernel/tables/memory.ts"
import { isDirty } from "../../../kernel/tables/disk.ts"
import { Head, MEMORY_PAGES } from "../../../kernel/tables/store.ts"
import { BrokenWord } from "../../../kernel/core/shared-numbers.ts"
import type { SharedDisk } from "../../../store/disk/disk.ts"
import type { DiskFile } from "../../../store/disk/disk-file.ts"
import { openInMemory, openVolume } from "../../../store/disk/volume.ts"
import { EMPTIED } from "../../../kernel/page/disk-mount.ts"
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
export class NearDisk {
  readonly disk: SharedDisk
  private readonly side: ReturnType<typeof diskSide>
  private readonly words: Int32Array
  private readonly w: Int32Array
  private left = 0
  private askedAt = 0
  private random = Number(process.env.SEED ?? 1)
  private hasEnded = false
  /** How often it forgot everything that it could. */
  forgot = 0
  constructor(
    memory: SharedArrayBuffer,
    at: KernelLayout,
    private readonly forgets = true,
    file: DiskFile = new RealFile(process.env.LAB_VOLUME),
    /** All files in memory together may have so many pages. */
    memoryPages = MEMORY_PAGES,
    /** Nothing is saved, as on a page without storage. */
    isInMemory = false,
  ) {
    this.words = new Int32Array(memory)
    this.w = this.words.subarray(at.base)
    if (isInMemory) formatInMemory(memory, at, memoryPages)
    this.side = diskSide(memory, at)
    const { make, wakes } = this.side
    this.disk = wakes(
      isInMemory
        ? openInMemory(memory, at, file, memoryPages, make)
        : openVolume(memory, at, file, memoryPages, EMPTIED, make),
    )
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
    // The real one ends as well when somebody has found the tables broken.
    if (this.hasEnded || this.words[G.Broken] !== BrokenWord.NONE) return
    const isAsked =
      this.serve() || Atomics.load(this.w, Head.SYNC_WANT) !== Atomics.load(this.w, Head.SYNC_DONE)
    if (Atomics.load(this.w, Head.SYNC_WANT) !== Atomics.load(this.w, Head.SYNC_DONE))
      this.disk.commit()
    if (isAsked) this.askedAt = performance.now()
    if (this.forgets && (this.left <= 0 || performance.now() - this.askedAt > QUIET_MS))
      this.forget()
    if (isAsked) setImmediate(this.turn)
    else ofWorker(this.turn, 1)
  }
  private serve(): boolean {
    const served = this.disk.serveLoads()
    if (served) this.left--
    return served
  }
  /** Save everything and drop all pages and names that nobody has in use. */
  forget(): void {
    const { disk, side, w } = this
    this.left = this.draw()
    this.askedAt = performance.now()
    this.forgot++
    if (isDirty(w)) disk.commit()
    while (disk.step());
    // The first time takes away the second chance.
    for (let time = 0; time < 2; time++)
      for (let page = 1; page < w[Head.PAGE_HIGH]!; page++) side.letGo(disk, page)
    side.namesGo(disk)
  }
}
/** The one that programs run on when `LAB_DISK` is set. */
export let nearDisk: NearDisk | undefined
export async function openNear(memory: SharedArrayBuffer, at: KernelLayout): Promise<void> {
  nearDisk = new NearDisk(memory, at, process.env.LAB_DISK !== CALM)
}
