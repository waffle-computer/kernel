/** A volume with two programs and its disk Worker, all in one thread. Whoever drives it decides who has a turn, and when the disk answers. */
import { Errno, FileType, newStat, OpenFlag } from "../../../../kernel/tables/files.ts"
import { PAGE_OWNER } from "../../../../kernel/tables/layout.ts"
import type { KernelLayout } from "../../../../kernel/tables/memory.ts"
import { Head, type Sizes } from "../../../../kernel/tables/store.ts"
import type { SharedDisk } from "../../../../store/disk/disk.ts"
import { openVolume } from "../../../../store/disk/volume.ts"
import { check } from "../../../kernel/audit/store.ts"
import { auditWatches } from "../../../kernel/audit/watches.ts"
import { checkDisk } from "../../../kernel/audit/disk.ts"
import type { Tables } from "../../../kernel/audit/tables.ts"
import { MemoryFile } from "../../../store/memory-file.ts"
import type { Check } from "../../rust/call-watch.ts"
import {
  type BuiltCore,
  type CallsInRust,
  PROGRAM_OWNER,
  rustTables,
} from "../../rust/volume-calls.ts"
import type { Answering } from "../calls.ts"
import { joinedLayout } from "../sizes.ts"
import { foldersIn } from "./folders-in-tables.ts"
import { isOwn, storyOf, type Told } from "./many-names-model.ts"
import { namesAtOdds } from "./names-at-odds.ts"

// The store logs what it could not write, and a full disk does that on purpose.
console.error = () => {}

/** What a file of one of these programs has, so often as the file says. */
const FILE_BYTES = 16

/** The volume's file. Somebody hears of each write and flush before it happens. */
export class WatchedFile extends MemoryFile {
  before = (): void => {}
  override write(from: Uint8Array, options: { at: number }): number {
    this.before()
    return super.write(from, options)
  }
  override flush(): void {
    this.before()
    super.flush()
  }
}

type Open = (file: WatchedFile, sizes: Sizes) => NamesVolume
/** The program gets a fresh realm for each search. */
export let openNames: Open = () => {
  throw new Error("this program has no core yet")
}
export function useRust(core: BuiltCore, check: Check): void {
  openNames = (file, sizes) => new NamesVolume(core, check, file, sizes)
}

export class NamesVolume implements Tables, Answering {
  readonly memory: Tables["memory"]
  readonly at: KernelLayout
  readonly w: Int32Array
  readonly disk: SharedDisk
  readonly programs: readonly CallsInRust[]
  /** Nobody gets an answer until somebody asks the disk Worker again. */
  isLate = false
  /** Others can have a turn in the middle of what the disk Worker does. */
  onPause = (): void => {}
  /** Whoever waits can look whether the answer is there. */
  onAnswered = (): void => {}
  /** The disk Worker writes what has changed. */
  isSaving = false
  private isAtWork = false
  private isPaused = false

  constructor(
    core: BuiltCore,
    hears: Check,
    readonly file: WatchedFile,
    sizes: Sizes,
  ) {
    // Let the other program run between short batches, even with only 64 rows.
    const tables = rustTables(core, hears, joinedLayout(sizes), {
      atOnce: 5,
      listedAtOnce: 11,
      tablePages: 8,
      tablePagesLimit: 6,
      tablePagesMost: 32,
    })
    const { memory, at } = tables
    this.memory = memory
    this.at = at
    this.w = new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT)
    const { make, answered } = tables.diskParts(() => this.pause())
    this.disk = openVolume(memory, at, file, undefined, undefined, make)
    this.disk.onAnswered = () => {
      answered()
      this.onAnswered()
    }
    file.before = () => this.pause()
    this.programs = [PAGE_OWNER, PROGRAM_OWNER].map((owner) => tables.callsWith(this, owner))
  }

  /** A call that needs the disk can't be made now. */
  get isAway(): boolean {
    return this.isAtWork || this.isLate
  }
  private pause(): void {
    if (!this.isAtWork || this.isPaused) return
    this.isPaused = true
    try {
      this.onPause()
    } finally {
      this.isPaused = false
    }
  }
  private work<T>(what: () => T): T {
    this.isAtWork = true
    try {
      return what()
    } finally {
      this.isAtWork = false
    }
  }
  save(): number | undefined {
    if (this.isAway) return undefined
    this.isSaving = true
    try {
      return this.work(() => this.disk.commit())
    } finally {
      this.isSaving = false
    }
  }
  serve(): boolean {
    if (this.isAway) return false
    this.work(() => this.disk.serveLoads())
    if (this.programs.some(({ waitsForSave }) => waitsForSave)) this.save()
    return true
  }
  putDown(): void {
    this.work(() => this.disk.putDown())
  }
  /** The disk Worker goes on with the tree, at most so many steps. */
  steps(most: number): void {
    this.work(() => {
      for (let left = most; left > 0 && this.disk.step(); left--);
    })
  }
  /** The disk takes nothing, or a save has failed and was not made again. */
  get isRefusing(): boolean {
    return this.disk.isRefusing || this.w[Head.FULL] !== 0
  }

  /** Every broken rule in memory, on the disk and between the two. */
  problems(): readonly string[] {
    const { memory, at } = this
    const watches = auditWatches({ words: new Int32Array(memory), at })
    return check(this).concat(checkDisk(this, this.disk), watches)
  }
  /** Every name that is in two places or in none. */
  namesAtOdds(): readonly string[] {
    return Array.from(foldersIn(this, this.disk)).flatMap(namesAtOdds)
  }

  /** Everything that a program finds, in the words of `Names.story`. */
  story(): string {
    return storyOf(Array.from(this.entries("")))
  }
  private *entries(folder: string): Generator<Told> {
    const calls = this.programs[0]!
    const handle = calls.open(folder === "" ? "/" : folder, OpenFlag.READ | OpenFlag.DIRECTORY, 0)
    const names = calls.names(handle)
    if (typeof names === "number") throw new Error(`cannot list ${folder}: ${names}`)
    calls.close(handle)
    const stat = newStat()
    for (const [place, name] of names.filter(isOwn).entries()) {
      const path = `${folder}/${name}`
      const errno = calls.stat(path, stat)
      const isFolder = stat.type === FileType.DIR
      const { ino: file, nlink } = stat
      if (errno !== 0) yield { path, place, text: `errno ${errno}`, file: path }
      else if (isFolder) yield { path, place, text: "folder", file }
      else yield { path, place, text: `says ${valueAt(calls, path)}, ${nlink} names`, file }
      if (errno === 0 && isFolder) yield* this.entries(path)
    }
  }
}

/** What a program writes into a file that says this. */
export const contentsOf = (value: number): Uint8Array => new Uint8Array(FILE_BYTES).fill(value)
/** What an open file says, or -errno. A file that nobody has written to says 0. */
export function valueOf(calls: CallsInRust, handle: number): number {
  const into = new Uint8Array(FILE_BYTES + 1)
  const count = calls.read(handle, into, 0)
  if (count <= 0) return count
  const bytes = into.subarray(0, count)
  const isWhole = count === FILE_BYTES && bytes.every((byte) => byte === into[0])
  return isWhole ? into[0]! : -Errno.IO
}
function valueAt(calls: CallsInRust, path: string): number {
  const handle = calls.open(path, OpenFlag.READ, 0)
  if (handle < 0) return handle
  const value = valueOf(calls, handle)
  calls.close(handle)
  return value
}
