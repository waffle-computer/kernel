/** The disk Worker's real loop, with the program and the page in the same thread. */
import { expect, spyOn } from "bun:test"
import { ENOSPC } from "../../../../core/control/errno.ts"
import { Busy, MappingCalls } from "../../../../kernel/shared-memory/calls.ts"
import type { Homes } from "../../../../kernel/shared-memory/sweep/keeper.ts"
import { pause } from "../../../../kernel/shared-memory/delivery/mail.ts"
import { HandleLost } from "../../../../store/disk/disk-file.ts"
import { doubtFile } from "../../../../store/disk/disk-hold.ts"
import { hasUnsavedInFiles } from "../../../../store/disk/unsaved.ts"
import {
  type DiskJob,
  type DiskMail,
  type OpenFile,
  runDisk,
} from "../../../../store/disk/disk-loop.ts"
import { ROOT_BLOCKS, SEGMENT_BLOCKS, SegmentUse } from "../../../../store/disk/space.ts"
import { DISK_OWNER, LANES } from "../../../../kernel/tables/layout.ts"
import { Head } from "../../../../kernel/tables/store.ts"
import { Volume } from "../../core/disk-volume.ts"
import { setAside, setSomeAside } from "../../../store/full-device.ts"
import type { MemoryFile } from "../../../store/memory-file.ts"
import { type Mapping, PAGE, PIECE, STORE_PAGE, until } from "./fixture.ts"
import { readerOf, Stored } from "./stored.ts"
import { inOne } from "../../core/replies.ts"

/** Three times the pages that the volume keeps in memory. */
export const LARGE = 48 * PAGE
const BUDGET = 256 * PAGE
/** Longer than a disk Worker waits for a mapped file in one turn, when it meets this a few times. */
export const HOLD_MS = 30
const LATE_MS = 40
/** Such a part of the cache an ordinary file changes at the same time. */
const SAVED_PART = 4
const SETTLED_AFTER = 6
export const FILLER = "/open/filler"
export const FILLED = 33
/** Pages behind these are only for the last few places. */
const FILLER_PAGES = 4000
/** With a few blocks less free than this, programs may write nothing more: a page for each in memory, and the volume's own. */
export const LAST_WRITABLE = 280
/** The page and the program are in this thread too, so the disk Worker may never sleep without hearing them. */
const ALWAYS_DUE: DiskMail = { isDue: () => true, heard: () => new Promise(() => {}) }
/** Whoever never waits for anything looks for ever, and then no timer ends the test either. */
const LOOKS_MOST = 4000

/** So much slower the clock goes than the one of the machine. */
const SLOWER = 100
/**
 * A page that is left gets another save only when the first one was quick. How fast this machine is has no part in it with such a clock.
 * `pass` lets that much time go by at once.
 */
export function slowClock() {
  const now = performance.now.bind(performance)
  const began = now()
  let passed = 0
  const clock = spyOn(performance, "now").mockImplementation(
    () => began + passed + (now() - began) / SLOWER,
  )
  return { pass: (ms: number) => void (passed += ms), stop: () => void clock.mockRestore() }
}

/** The program and the page have the scene, and `runDisk` has the volume. */
export class Loop {
  readonly stored: Stored
  /** How often the disk Worker has looked for its buffer, which each try to save does. */
  looks = 0
  /** In which saves of the disk it did that for each part. */
  readonly tries = new Map<number, Set<number>>()
  saves = 0
  /** Between two saves of the disk, while programs still run. */
  afterSave = (): void => {}
  /** Nothing gets a page in memory. */
  isFull = false
  /** Before the disk Worker makes room, while nobody has the buffer. */
  onRoom = (): void => {}
  /** Before the disk brings a page for a mapped file. */
  onLoad = (): void => {}
  private open: { isLost: boolean } | undefined
  /** For each sync that was answered, what the disk had then. */
  private readonly answered: { want: number; file: MemoryFile }[] = []
  private isThere = true
  private ended: Promise<void> | undefined
  private isLate = false

  constructor({ pages }: { readonly pages?: number } = {}) {
    this.stored = new Stored({
      budget: BUDGET,
      volume: new Volume(undefined, pages),
      homes: (own) => this.late(own),
      loader: (own) => {
        const room = (make: (pages: number) => number) => (pages: number) => {
          this.onRoom()
          return this.isFull ? -ENOSPC : make(pages)
        }
        return {
          ...own,
          room: room(own.room),
          savedRoom: room(own.savedRoom),
          load: (...page) => {
            this.onLoad()
            return this.isFull ? -ENOSPC : own.load(...page)
          },
        }
      },
    })
    const { disk, volume } = this.stored
    const save = disk.save.bind(disk)
    disk.save = (...how) => {
      this.saves++
      save(...how)
      this.afterSave()
    }
    const answer = disk.answer.bind(disk)
    disk.answer = (want, ...others) => {
      const file = volume.file.crashed(() => false)
      this.answered.push({ want, file })
      return answer(want, ...others)
    }
  }
  private late(own: Homes): Homes {
    return {
      get: (part) => {
        this.tries.set(part, (this.tries.get(part) ?? new Set()).add(this.saves))
        if (++this.looks > LOOKS_MOST) throw new Error("looks for its buffer for ever")
        return this.isLate ? undefined : own.get(part)
      },
      request: async (part) => {
        if (this.isLate) await pause(LATE_MS)
        this.isLate = false
        return own.request(part)
      },
      leaving: (part) => own.leaving(part),
    }
  }
  /** The page's message with the buffer comes only some time after the disk Worker has asked for it. */
  delay(): void {
    this.isLate = true
  }

  /** `own` is what a test does in another way. */
  start(own: Partial<Pick<DiskJob, "mail" | "sleep" | "onUnsaved" | "takeLock">> = {}): void {
    const { disk, volume, sweep: mapped, words: w } = this.stored
    const { at } = this.scene.world
    const nothing = async (): Promise<void> => {}
    const isThere = async (): Promise<boolean> => this.isThere
    const reopen = async (): Promise<boolean> => {
      opened.isLost = false
      return this.isThere
    }
    const opened = Object.assign(volume.file, {
      isLost: false,
      isSiteKept: isThere,
      isCurrent: isThere,
      reopen,
      close() {},
    })
    this.open = opened
    const file = opened as unknown as OpenFile
    const lock = { takeLock: nothing, giveLockBack: nothing }
    const job = { w, at, owner: DISK_OWNER + 1, disk, file, mapped, mail: ALWAYS_DUE }
    this.ended = runDisk({ ...job, ...lock, ...own }).catch((error: unknown) => {
      if (this.isThere) this.scene.errors.push(error)
    })
  }
  /** The browser has ended the open file. The loop opens it again. */
  loseFile(): never {
    this.open!.isLost = true
    throw new HandleLost("the browser has ended it")
  }
  /** The site's data is cleared, which ends every mount. */
  async end(): Promise<void> {
    this.isThere = false
    doubtFile(this.w)
    await this.ended
    this.scene.end()
  }

  get scene(): Stored["scene"] {
    return this.stored.scene
  }
  get w(): Int32Array {
    return this.stored.words
  }
  async mapped(size: number, path?: string, step?: number): Promise<OneMapped> {
    return this.map(await this.stored.cold(size, path, step), size)
  }
  /** The same, but programs have written it page by page from its start to its end. */
  async mappedAsWritten(size: number, path: string): Promise<OneMapped> {
    this.savePages(path, 1, size / STORE_PAGE)
    return this.map(this.scene.open(path), size)
  }
  private async map(fd: number, size: number): Promise<OneMapped> {
    const mapping = await this.scene.map(fd, size)
    // Reserving pages for the mapping may be a change of its own.
    this.saveRest()
    return { fd, mapping }
  }
  /** Programs write these pages of a file as usual, and nobody has saved them yet. */
  writePages(path: string, value: number, count: number, first = 0): void {
    const { scene, stored } = this
    const { by, seat } = scene.world
    const fd = scene.open(path)
    const ino = scene.world.rowOf(path)
    const page = new Uint8Array(STORE_PAGE).fill(value)
    for (let i = first; i < first + count; i++) {
      expect(stored.disk.loader.load(ino, i, 1)).toBe(0)
      expect(by.seek(seat.proc, fd, i * STORE_PAGE, 0)).toBe(i * STORE_PAGE)
      expect(by.write(seat.proc, fd, page)).toBe(STORE_PAGE)
    }
    expect(by.close(seat.proc, fd)).toBe(0)
  }
  /** The same, and the disk has them. */
  savePages(path: string, value: number, count: number): void {
    const most = this.stored.volume.at.pages / SAVED_PART
    for (let first = 0; first < count; first += most) {
      this.writePages(path, value, Math.min(most, count - first), first)
      this.saveRest()
    }
  }
  saveRest(): void {
    expect(this.stored.disk.commit()).toBe(0)
    this.stored.evict()
  }
  /** What was given up is free only once some more commits are there. */
  settleSpace(): void {
    for (let i = 0; i < SETTLED_AFTER; i++) this.savePages("/open/small", i, 1)
  }
  /** An ordinary file takes the rest, except so many places, and the volume's file doesn't grow any more. */
  fillTo(free: number): void {
    const { disk, volume } = this.stored
    volume.file.limit = volume.file.getSize()
    this.settleSpace()
    this.savePages(FILLER, FILLED, disk.space.free - free)
    this.settleSpace()
    let end = FILLER_PAGES
    while (disk.space.free > free) {
      this.writePages(FILLER, FILLED, 1, end++)
      this.saveRest()
    }
  }
  /** The same with about so many, which are fewer than programs have to find. They were still let write when the disk had these last ones. */
  fillBelow(free: number): void {
    this.fillTo(LAST_WRITABLE)
    this.writePages("/open/last", FILLED, this.stored.disk.space.free - free)
    this.saveRest()
    expect(this.stored.disk.space.free).toBeLessThan(free + SETTLED_AFTER)
    expect(this.w[Head.FULL]).not.toBe(0)
  }
  /** As after some time in which nobody saves anything. */
  setAside(): void {
    setAside(this.stored.disk)
    expect(this.stored.disk.lacksAside).toBe(false)
  }
  /** The same, but only until this is so. */
  setAsideUntil(isEnough: () => boolean): void {
    const { disk } = this.stored
    while (!isEnough()) {
      expect(disk.lacksAside).toBe(true)
      setSomeAside(disk)
    }
  }
  /** From now on each flush takes so long. */
  slowFlush(clock: ReturnType<typeof slowClock>, ms: number): void {
    const { file } = this.stored.volume
    const flush = file.flush.bind(file)
    file.flush = () => {
      clock.pass(ms)
      flush()
    }
  }
  /** After `fillDevice`: somebody else has deleted something. */
  makeRoom = (): void => {}
  /**
   * The machine's own disk has places for all that has one now, and for nothing else. The volume finds that out only at a write.
   * `isAsideThere`: false when the disk has nothing of what was set aside, although that was written once.
   */
  fillDevice(isAsideThere = true): void {
    const { space } = this.stored.disk
    const { file } = this.stored.volume
    const hasPlace = (block: number): boolean => {
      const use = space.useOf(Math.floor(block / SEGMENT_BLOCKS))
      if (block < ROOT_BLOCKS || use === SegmentUse.LOG) return true
      return space.written.has(block) && (isAsideThere || use !== SegmentUse.EMPTY)
    }
    const there = new Set(
      Array.from({ length: space.segments * SEGMENT_BLOCKS }, (_, i) => i).filter(hasPlace),
    )
    const write = file.write.bind(file)
    this.makeRoom = () => void (file.write = write)
    file.write = (from, options) => {
      const end = options.at + from.length
      for (let at = options.at; at < end; at += STORE_PAGE)
        if (!there.has(Math.floor(at / STORE_PAGE)))
          throw new DOMException("no space left on device", "QuotaExceededError")
      return write(from, options)
    }
  }
  /** `fsync` asks. 0 when there is nothing to wait for. */
  ask(): number {
    const { core, caller } = this.scene
    return Number((inOne(core) as unknown as Saves).save_all(caller))
  }
  /** And hears its errno. */
  async hears(ticket: number): Promise<number> {
    expect(ticket).toBeGreaterThan(0)
    await this.until("the sync is answered", () => this.w[Head.SYNC_DONE]! - ticket >= 0)
    return this.w[Head.SYNC_ERRNO]!
  }
  /** What the disk had when it answered that sync. */
  savedFor(ticket: number): (at: number) => number {
    return readerOf(this.answered.find(({ want }) => want - ticket >= 0)!.file)
  }
  async until(what: string, isDone: () => boolean): Promise<void> {
    const { errors } = this.scene
    await until(what, () => isDone() || errors.length > 0)
    expect(errors).toEqual([])
  }
  /**
   * The disk has all that the files' pages have, and of `part` all that its buffer has too. Whoever wants to see that on the disk looks
   * once after this, because each look mounts the volume in this thread.
   */
  async filesAreSaved(part?: number): Promise<void> {
    const store = { w: this.w, at: this.scene.world.at }
    const isInFiles = (): boolean => part === undefined || !this.scene.isDirty(part)
    await this.until("the files are saved", () => isInFiles() && !hasUnsavedInFiles(store))
  }
  /** Another Worker, which can have the buffer to itself. */
  async other(part: number): Promise<(action: Busy) => number> {
    const { scene } = this
    const lane = scene.forWorker(LANES)
    expect(await scene.join(lane).request(part)).toBe(0)
    const calls = new MappingCalls(lane)
    return (action) => calls.call("mapping_busy", lane.caller(0), part, action)
  }
  /** It does that again and again. */
  async contend(part: number): Promise<() => void> {
    const busy = await this.other(part)
    let isHeld = false
    return () => {
      if (isHeld) return
      isHeld = true
      expect(busy(Busy.Take)).toBe(0)
      setTimeout(() => {
        expect(busy(Busy.Release)).toBe(0)
        isHeld = false
      }, HOLD_MS)
    }
  }
}
interface OneMapped {
  readonly fd: number
  readonly mapping: Mapping
}
interface Saves {
  save_all(caller: number): bigint
}
export function isWhole(read: (at: number) => number, value: number, size = LARGE): void {
  const pieces = Array.from({ length: size / PIECE }, (_, i) => read(i * PIECE))
  expect(new Set(pieces)).toEqual(new Set([value]))
}
