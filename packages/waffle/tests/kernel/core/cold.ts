/** A small system on a real disk volume in the same Worker, for calls that have to wait for that. */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { FIRST_PROCESS_LOAD, type Sizes } from "../../../kernel/tables/memory.ts"
import { DISK_OWNER, Errno, P, PROC_BASE } from "../../../kernel/tables/layout.ts"
import { Head, LoadField, LoadState } from "../../../kernel/tables/store.ts"
import { MemoryFile } from "../../store/memory-file.ts"
import { loseDisk } from "../core.ts"
import { NearDisk } from "../late/near-disk.ts"
import { worldOn } from "../world.ts"
import { Core, coreNamed } from "./builds.ts"
import { CheckedCore } from "./checked.ts"
import type { Findings } from "./findings.ts"
import { parking, stat } from "./programs.ts"

/** A call never asks so often. */
export const MOST_PARKS = 5000

/** A file that the browser can no longer read. */
export class BadFile extends MemoryFile {
  isBad = false
  override read(into: Uint8Array, place: { at: number }): number {
    if (this.isBad) throw new Error("this place cannot be read")
    return super.read(into, place)
  }
}
/** A small system whose files are on a disk. It forgets everything that it can before each call that is tried. */
export class Cold {
  readonly file = new BadFile()
  readonly h: Hand
  readonly near: NearDisk
  /** How often the last call slept. */
  parks = 0
  private isLost = false
  constructor(
    private readonly f: Findings,
    sizes?: Sizes,
    most?: number,
  ) {
    const disks: NearDisk[] = []
    const world = worldOn((memory, at) => {
      disks.push(new NearDisk(memory, at, false, this.file, most, most !== undefined))
    }, sizes)
    this.near = disks[0]!
    this.h = new Hand(false).with(world)
  }
  get question(): number {
    return Head.LOADS + (FIRST_PROCESS_LOAD + this.h.task.slot) * LoadField.WORDS
  }
  get words(): Int32Array {
    return this.h.world.store
  }
  /** What the disk does when it is woken. */
  serve(): void {
    const { disk } = this.near
    disk.serveLoads()
    if (this.isToSave) disk.commit()
  }
  get isAsked(): boolean {
    return this.words[this.question + LoadField.STATE] === LoadState.ASKED
  }
  /** Something waits for the disk Worker to save everything. */
  get isToSave(): boolean {
    return this.words[Head.SYNC_WANT] !== this.words[Head.SYNC_DONE]
  }
  /** The disk Worker is gone, as the page finds out. */
  lose(): void {
    const { at, kernel } = this.h.world
    this.isLost = true
    loseDisk(this.words, at, DISK_OWNER + 1)
    kernel.wakeDiskWaiters()
  }
  /** From now on the disk has no room for more. `isNews`: something has changed since it found that out. */
  fillUp(isNews: boolean): void {
    const { words } = this
    this.near.disk.commit()
    words[Head.FULL] = Errno.NOSPC
    words[Head.FULL_AT] = words[Head.CHANGES]! - Number(isNews)
  }
  /** The previous Worker stopped after publishing the request but before waking the disk. */
  leaveAsked(inode: number): void {
    const { words, question } = this
    words[question + LoadField.INODE] = inode
    words[question + LoadField.FIRST] = 0
    words[question + LoadField.COUNT] = 1
    words[question + LoadField.STATE] = LoadState.ASKED
  }
  /** An answer to the question of the program, without anything behind it. */
  answer(errno = 0): void {
    const { words, question } = this
    this.f.isTrue("the program has a question", this.isAsked)
    words[question + LoadField.ERRNO] = errno
    words[question + LoadField.STATE] = LoadState.DONE
    this.h.world.kernel.wakeDiskWaiters()
  }
  look(path: string): ReturnType<Hand["look"]> {
    this.f.equal(
      `stat ${path}`,
      this.try((h) => stat(h, path)),
      0,
    )
    return this.h.look(path)
  }
  /** What a call answers, when `park` runs wherever it would sleep. */
  try(call: (h: Hand) => number, park = (): void => this.serve()): number {
    this.parks = 0
    const { words } = this
    const woken = words[Head.DISK_WAKE]
    parking.park = () => {
      if (++this.parks > MOST_PARKS) throw new Error("it asks for ever")
      this.f.isTrue("it waits for nothing", this.isAsked || this.isToSave)
      this.f.isTrue("nobody will answer it", !this.isLost)
      this.f.isTrue("nobody has woken the disk Worker", words[Head.DISK_WAKE] !== woken)
      park()
    }
    try {
      return call(this.h)
    } finally {
      parking.park = undefined
    }
  }
  gives(what: string, call: (h: Hand) => number, want: number, park?: () => void): void {
    const { f, h } = this
    f.equal(what, this.try(call, park), want)
    const kept = h.world.kernel.words[PROC_BASE + h.task.slot * P.WORDS + P.Uses]
    f.equal(`${what}: the open file that it still keeps`, kept, 0)
  }
  /** The same with nothing in memory that can leave it. The call has to wait for that, and has to be made in Rust all the same. */
  cold(what: string, call: (h: Hand) => number, want: number, park?: () => void): void {
    const { f, h } = this
    const { core } = h.world.kernel
    this.near.forget()
    if (core instanceof CheckedCore) core.tally.clear()
    this.gives(what, call, want, park)
    f.isTrue(`${what}: it waited for nothing`, this.parks > 0)
    // TypeScript takes that away when the program makes its next call.
    if (coreNamed(process.env.LAB_CORE) !== Core.TYPESCRIPT)
      f.equal(`${what}: the question that is left`, this.words[this.question + LoadField.STATE], 0)
    if (!(core instanceof CheckedCore)) return
    const missed = Object.entries(core.tally.calls).filter(([, { missed }]) => missed > 0)
    f.equal(`${what}: went on in TypeScript`, missed.map(([name]) => name).join(), "")
  }
}
