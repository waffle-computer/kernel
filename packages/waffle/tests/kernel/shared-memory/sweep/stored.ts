import { expect } from "bun:test"
import { ENOSPC } from "../../../../core/control/errno.ts"
import { DiskSweep } from "../../../../kernel/shared-memory/sweep/disk.ts"
import type { Homes } from "../../../../kernel/shared-memory/sweep/keeper.ts"
import type { DiskLoader } from "../../../../kernel/shared-memory/sweep/needs.ts"
import type { SharedDisk } from "../../../../store/disk/disk.ts"
import { openVolume } from "../../../../store/disk/volume.ts"
import { SharedStore } from "../../core.ts"
import { OpenFlag, ROOT_INO } from "../../../../kernel/tables/files.ts"
import { DISK_OWNER } from "../../../../kernel/tables/layout.ts"
import { Head, layoutOf } from "../../../../kernel/tables/store.ts"
import { Volume } from "../../core/disk-volume.ts"
import type { MemoryFile } from "../../../store/memory-file.ts"
import { type Mapping, PIECE, Scene, STORE_PAGE } from "./fixture.ts"

export const PATH = "/open/mapped"
export const OTHER = "/open/other"
/** Such a part of the memory for pages is written one after the other, or a file would fill it. */
const COLD_PART = 4

interface Options {
  readonly budget?: number
  readonly volume?: Volume
  /** What stands between the sweep and its disk, or between it and the page. */
  readonly loader?: (own: DiskLoader) => DiskLoader
  readonly homes?: (own: Homes) => Homes
}

/** A stored volume in memory, with the disk Worker's loop as short as it can be. */
export class Stored {
  readonly volume: Volume
  readonly scene: Scene
  readonly failures: unknown[] = []
  readonly sweep: DiskSweep
  readonly disk: SharedDisk
  constructor({
    budget,
    volume = new Volume(),
    loader = (own) => own,
    homes = (own) => own,
  }: Options = {}) {
    this.volume = volume
    this.disk = this.volume.disk
    this.scene = new Scene({
      world: this.volume.h.world,
      serve: () => this.disk.serveLoads(),
      ...(budget !== undefined && { budget }),
    })
    const core = this.scene.forWorker(DISK_OWNER)
    const own = homes(this.scene.join(core))
    const failed = (error: unknown): void => void this.failures.push(error)
    this.sweep = new DiskSweep(core, loader(this.loader), own, failed)
  }
  get loader(): DiskLoader {
    const { loader } = this.disk
    const savedRoom = (pages: number): number => {
      this.evict()
      return Atomics.load(this.words, Head.PAGES_LEFT) >= pages ? 0 : -ENOSPC
    }
    const room = (pages: number): number => loader.room!(pages)
    return Object.assign({ room, savedRoom, placesForMapped: () => Infinity }, loader)
  }
  get want(): number {
    return Atomics.load(this.words, Head.SYNC_WANT)
  }
  /** As the loop does it for whoever waits for a sync. */
  async commit(): Promise<number> {
    const saved = await this.sweep.save(this.want)
    expect(saved).toEqual({ want: this.want, errno: 0 })
    this.disk.save(true)
    return this.disk.answer(this.want)
  }
  get words(): Int32Array {
    return this.scene.world.store
  }
  /** Everything that is saved leaves memory. */
  evict(): void {
    const { core, at } = this.volume
    for (let i = 0; i < 3; i++) core.letPagesGo(0, at.pages, at.pages)
  }
  /** What the next mount finds. */
  get saved(): (at: number) => number {
    return this.savedIn(PATH)
  }
  savedIn(path: string): (at: number) => number {
    return readerOf(
      this.volume.file.crashed(() => false),
      path,
    )
  }
  /**
   * A file with ones in it, all on the disk and none in memory. Usually in each page, so each save of one also gives a place back. With
   * a larger step the pages in between have none yet.
   */
  async cold(size: number, path = PATH, step = STORE_PAGE): Promise<number> {
    const fd = this.scene.open(path)
    this.scene.resize(fd, size)
    this.evict()
    const most = Math.floor(this.volume.at.pages / COLD_PART) * STORE_PAGE
    for (let at = 0; at < size; at += step) {
      this.fillPage(fd, at)
      if ((at + step) % most !== 0) continue
      expect(this.disk.commit()).toBe(0)
      this.evict()
      // The file's map has left with its pages.
      expect(this.disk.loader.load(this.scene.world.rowOf(path), at / STORE_PAGE, 1)).toBe(0)
    }
    expect(this.disk.commit()).toBe(0)
    this.evict()
    return fd
  }
  private fillPage(fd: number, at: number): void {
    const { by, seat } = this.scene.world
    expect(by.seek(seat.proc, fd, at, 0)).toBe(at)
    expect(by.write(seat.proc, fd, new Uint8Array(STORE_PAGE).fill(1))).toBe(STORE_PAGE)
  }
  writeAll({ part, length }: Mapping, value: number): void {
    for (let at = 0; at < length; at += PIECE) this.scene.write(part, at, value)
  }
  /** The disk Worker ends, and nobody can read the volume any more. */
  lose(): void {
    const { recipients, agent } = this.scene
    recipients.delete(DISK_OWNER)
    agent.takeOver(DISK_OWNER)
    this.words[Head.DISK_GONE] = 1
    expect(agent.loseDisk()).toBe(true)
  }
}

/** A byte of the file, as the next mount of that volume finds it. */
export function readerOf(file: MemoryFile, path = PATH): (at: number) => number {
  const at = layoutOf({ inodes: 4096, dentries: 8192, handles: 32, pages: 1024 })
  const memory = new SharedArrayBuffer(at.bytes)
  const disk = openVolume(memory, at, DISK_OWNER + 1, file)
  const store = new SharedStore(memory, at, 1)
  store.loader = disk.loader
  store.actFor(0, 0)
  const handle = store.open(ROOT_INO, path, OpenFlag.READ, 0)
  expect(handle).toBeGreaterThanOrEqual(0)
  return (position) => {
    const into = new Uint8Array(1)
    if (store.read(handle, into, position) < 0) disk.serveLoads()
    expect(store.read(handle, into, position)).toBe(1)
    return into[0]!
  }
}
