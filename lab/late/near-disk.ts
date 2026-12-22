/**
 * A disk in the same thread as the programs, for tests under Bun. Nobody can sleep until it answers, because it only gets
 * its turn when the event loop does. It forgets as much as it can again and again, so programs always have to wait.
 */
import { execFileSync } from "node:child_process"
import { closeSync, fsyncSync, ftruncateSync, mkdtempSync, openSync, readSync, rmSync, fstatSync, writeSync } from "node:fs"
import { Kernel } from "../combined/kernel/kernel.ts"
import { DISK_OWNER } from "../combined/kernel/layout.ts"
import { bufferOf } from "../combined/kernel/memory.ts"
import type { SharedDisk } from "../files/src/shared/disk.ts"
import type { DiskFile } from "../files/src/shared/disk-file.ts"
import { isDirty } from "../files/src/shared/disk-state.ts"
import { Head, type Layout, MEMORY_PLACES } from "../files/src/shared/layout.ts"
import { openVolume } from "../files/src/shared/volume.ts"

/** It forgets after this many answers, or a number between the two, so that every call gets on. */
const FORGETS_AFTER = [12, 60] as const
/** And after this many milliseconds without a question. */
const QUIET_MS = 4
/** `LAB_DISK` for one that forgets only what it must. */
const CALM = "calm"
const SCRATCH = process.env.TMPDIR ?? "/work/tmp"

class RealFile implements DiskFile {
  private readonly directory = mkdtempSync(`${SCRATCH}/redesign-late-disk-`)
  private readonly fd: number
  /** Empty, or a copy of the volume at `from`. */
  constructor(from?: string) {
    const path = `${this.directory}/volume`
    if (from) execFileSync("cp", ["--reflink=auto", "--sparse=always", from, path])
    this.fd = openSync(path, from ? "r+" : "w+")
    process.on("exit", () => this.close())
  }
  close(): void {
    closeSync(this.fd)
    rmSync(this.directory, { recursive: true })
  }
  read(into: Uint8Array, { at }: { at: number }): number {
    return readSync(this.fd, into, 0, into.length, at)
  }
  write(from: Uint8Array, { at }: { at: number }): number {
    return writeSync(this.fd, from, 0, from.length, at)
  }
  flush(): void {
    fsyncSync(this.fd)
  }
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
  readonly names: { makeRoom(rows: number, slots: number, keep: number): boolean; readonly evicted: number }
}

export class NearDisk {
  readonly disk: SharedDisk
  private readonly w: Int32Array
  private left = 0
  private askedAt = 0
  private random = Number(process.env.SEED ?? 1)
  /** How often it forgot everything that it could. */
  forgot = 0
  constructor(whole: WebAssembly.Memory, private readonly at: Layout, private readonly forgets = true) {
    const shared = bufferOf(whole)
    this.w = new Int32Array(shared, at.base * Int32Array.BYTES_PER_ELEMENT)
    this.disk = openVolume(shared, at, DISK_OWNER + 1, new RealFile(process.env.LAB_VOLUME), MEMORY_PLACES)
    const kernel = new Kernel(whole, at, DISK_OWNER)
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
  private readonly turn = (): void => {
    const isAsked = this.serve() || Atomics.load(this.w, Head.SYNC_WANT) !== Atomics.load(this.w, Head.SYNC_DONE)
    if (Atomics.load(this.w, Head.SYNC_WANT) !== Atomics.load(this.w, Head.SYNC_DONE)) this.disk.commit()
    if (isAsked) this.askedAt = performance.now()
    if (this.forgets && (this.left <= 0 || performance.now() - this.askedAt > QUIET_MS)) this.forget()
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
    for (let time = 0; time < 2; time++) disk.locked(() => {
      for (let page = 1; page < w[Head.PAGE_HIGH]!; page++) cache.evict(page)
    })
    names.makeRoom(at.inodes, at.dentries, 0)
  }
}
/** The one that programs run on when `LAB_DISK` is set. */
export let nearDisk: NearDisk | undefined
export async function openNear(whole: WebAssembly.Memory, at: Layout): Promise<void> {
  nearDisk = new NearDisk(whole, at, process.env.LAB_DISK !== CALM)
}
