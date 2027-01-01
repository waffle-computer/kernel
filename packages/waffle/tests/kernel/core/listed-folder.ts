/** A directory of which some names are only on the disk and others in memory, and a program that lists it. For `disk-listing.ts`. */
import { AREA } from "../../../kernel/core/area.ts"
import type { RustCore } from "../../../kernel/core/core.ts"
import type { NameLimits } from "../../../kernel/core/disk/limits.ts"
import { FileType } from "../../../kernel/tables/files.ts"
import { type P, THREAD_OVER } from "../../../kernel/tables/layout.ts"
import { FIRST_PROCESS_LOAD } from "../../../kernel/tables/memory.ts"
import {
  Absent,
  Head,
  InodeField as I,
  LoadField,
  LoadState,
} from "../../../kernel/tables/store.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import type { Hand } from "../../../../../lab/combined/core/cases.ts"
import { endProcess } from "../processes.ts"
import { ABOVE, DIRECTORY, Folder } from "./away-folder.ts"
import type { Dice } from "./dice.ts"
import { CREATE, Volume } from "./disk-volume.ts"
import type { Findings } from "./findings.ts"
import { entriesOf, type ListedName, namesIn } from "./listed-names.ts"
import { BUFFER, Program } from "./program.ts"
import { mkdir, mkfifo, rename, rmdir, symlink, unlink, wait } from "./programs.ts"
import { childOf } from "./relatives.ts"

/** Of any program, in bytes. */
export const MOST_ROOM = 61_440
const [HERE, ABOVE_IT] = [1, 2] as const
/** No call here asks as often. */
const TOO_OFTEN = 200

/** What `fd_readdir` says of each, and how it is made. */
export const KINDS: readonly (readonly [type: number, make: (h: Hand, path: string) => number])[] =
  [
    [FileType.FILE, (h, path) => h.world.five.close(h.open(path, CREATE))],
    [FileType.DIR, mkdir],
    [FileType.LINK, (h, path) => symlink(h, "anywhere", path)],
    // Preview 1 has no number for a FIFO.
    [FileType.UNKNOWN, mkfifo],
  ]
const FILE = 0

/** Where two answers differ first, or nothing. */
function firstDifference(got: Uint8Array, want: Uint8Array): string {
  const at = want.findIndex((byte, i) => byte !== got[i])
  if (at === -1 && got.length === want.length) return ""
  const shown = (entries: Uint8Array): string => {
    const names = namesIn(entries)
    return `${entries.length} bytes, ${names.length} names up to ${names.at(-1)?.cookie}`
  }
  return `byte ${at}: ${shown(got)} instead of ${shown(want)}`
}

export class ListedFolder {
  readonly folder: Folder
  readonly program: Program
  readonly fd: number
  /** All of them by their names, in the order of a listing. */
  readonly names = new Map<string, ListedName>()
  /** Those that are in memory, and so can go or get another name before single names come from the disk. */
  readonly here = new Set<string>()
  /** Comes each time when the program waits, before the disk Worker does. */
  meanwhile: () => void = () => {}
  /** How often the last call has waited. */
  waits = 0
  private made = 0
  /** `away` of its names are only on the disk. */
  constructor(
    readonly f: Findings,
    away: number,
    { limits, pages, dice }: { limits?: Partial<NameLimits>; pages?: number; dice?: Dice } = {},
  ) {
    this.folder = new Folder(f, 0, String, new Volume(undefined, pages, limits))
    for (let i = 0; i < away; i++) this.add(i % KINDS.length, dice?.below(200))
    f.equal("the save before", this.disk.commit(), 0)
    this.folder.letNamesGo()
    this.folder.make()
    this.here.clear()
    this.fd = this.h.open(DIRECTORY)
    this.program = new Program(this.h)
    this.program.by = childOf(this.h, this.h.task)
    this.program.onPark = () => {
      if (++this.waits > TOO_OFTEN) throw new Error("it asks for ever")
      this.meanwhile()
      this.serve()
    }
  }
  get h(): Hand {
    return this.folder.volume.h
  }
  get disk(): Volume["disk"] {
    return this.folder.volume.disk
  }
  get w(): Int32Array {
    return this.folder.w
  }
  serve(): void {
    this.disk.serveLoads()
    if (this.w[Head.SYNC_WANT] !== this.w[Head.SYNC_DONE]) this.disk.commit()
  }

  // The programs beside it

  /** A name that the table doesn't have is not asked for yet. Until then the directory says for this moment that it has no other names. */
  private asWhole<T>(work: () => T): T {
    const { folder } = this
    const absent = folder.word(I.ABSENT)
    folder.set(I.ABSENT, Absent.NONE)
    try {
      return work()
    } finally {
      folder.set(I.ABSENT, absent)
    }
  }
  /** Makes a new one. The longest have 255 bytes. */
  add(kind = FILE, longer = 0): string {
    const name = `${this.made++}${"n".repeat(longer)}`
    const [type, make] = KINDS[kind]!
    const path = `${DIRECTORY}/${name}`
    this.asWhole(() => this.f.equal(`make ${name}`, make(this.h, path), 0))
    this.put(name, type, this.fileOf(path))
    return name
  }
  remove(name: string): void {
    const path = `${DIRECTORY}/${name}`
    const isDirectory = this.names.get(name)!.type === FileType.DIR
    const errno = this.asWhole(() => (isDirectory ? rmdir : unlink)(this.h, path))
    this.f.equal(`remove ${name}`, errno, 0)
    this.lose(name)
  }
  /** Gives it a new name, or the one of another file. */
  rename(name: string, to = `${this.made++}moved`): void {
    const { type, file } = this.names.get(name)!
    const [from, goal] = [`${DIRECTORY}/${name}`, `${DIRECTORY}/${to}`]
    const errno = this.asWhole(() => rename(this.h, from, goal))
    this.f.equal(`rename ${name} to ${to}`, errno, 0)
    this.lose(name)
    this.lose(to)
    this.put(to, type!, file)
  }
  private lose(name: string): void {
    this.names.delete(name)
    this.here.delete(name)
  }
  /** Each new name is behind all others. */
  private put(name: string, type: number, file: number): void {
    const cookie = Math.max(...this.folder.names.keys())
    const last = Array.from(this.names.values()).at(-1)?.cookie ?? 0
    this.f.isTrue(`${name} is behind all others, ${cookie} after ${last}`, cookie > last)
    this.names.set(name, { name, type, file, cookie })
    this.here.add(name)
  }
  /** Its number, which a listing shows too. */
  private fileOf(path: string): number {
    return this.asWhole(() => this.h.look(path, { nofollow: true })).ino
  }

  // Listings

  /** All that is there behind this cookie now. */
  behind(cookie: number): Uint8Array {
    const { h, folder } = this
    const dots = [
      { name: ".", cookie: HERE, file: folder.file, type: FileType.DIR },
      { name: "..", cookie: ABOVE_IT, file: h.look(ABOVE).ino, type: FileType.DIR },
    ]
    const all = dots.concat(Array.from(this.names.values()) as typeof dots)
    return entriesOf(all.filter((each) => each.cookie > cookie))
  }
  /** What one call gives. */
  call(cookie: number, room: number, program = this.program): Uint8Array | number | undefined {
    this.waits = 0
    const errno = program.readdir(this.fd, room, cookie)
    return errno === 0 ? program.bytes.slice(BUFFER, BUFFER + program.moved!) : errno
  }
  /** One call, which has to give as much of a plain list as it has room for. Answers where the next one goes on, or 0 at the end. */
  list(cookie: number, room: number, program = this.program): number {
    const what = `${room} bytes behind ${cookie}`
    const got = this.call(cookie, room, program)
    // Whatever has changed while it waited is in it too.
    const want = this.behind(cookie).subarray(0, room)
    if (!(got instanceof Uint8Array)) {
      this.f.equal(what, got, 0)
      return 0
    }
    this.f.equal(what, firstDifference(got, want), "")
    // Whoever reads no more than a step gives at once asks once.
    if (room <= AREA.STAGE_BYTES)
      this.f.isTrue(`${what}: it waited ${this.waits} times`, this.waits <= 1)
    return got.length < room ? 0 : (namesIn(got).at(-1)?.cookie ?? cookie)
  }
  listAll(room: number, program = this.program): void {
    for (let next = this.list(0, room, program); next > 0;) next = this.list(next, room, program)
  }

  // Who asks

  questionOf({ slot }: Task): number {
    return Head.LOADS + (FIRST_PROCESS_LOAD + slot) * LoadField.WORDS
  }
  isAsked(task: Task): boolean {
    return this.w[this.questionOf(task) + LoadField.STATE] === LoadState.ASKED
  }
  /** Another program that has the same open directory. It waits as `onPark` says. */
  another(onPark: () => void, by = childOf(this.h, this.h.task)): Program {
    const program = new Program(this.h)
    program.by = by
    program.onPark = onPark
    return program
  }
  /** It is killed wherever it is, and its parent has heard of it. */
  kill({ slot }: Task): void {
    const { kernel } = this.h.world
    endProcess(kernel, slot, 9)
    wait(this.h)
  }
  /** Only this thread ends. */
  endThread({ slot }: Task): void {
    ;(this.h.world.kernel.core as RustCore).end(slot, THREAD_OVER)
  }
  /** How often somebody has woken the disk Worker. */
  get wakes(): number {
    return this.w[Head.DISK_WAKE]!
  }
  wordOf({ slot }: Task, word: P): number {
    return this.h.world.kernel.proc(slot, word)
  }
  /** No page is free while `work` runs, and none can leave. */
  withoutPages(work: () => void): void {
    this.folder.letPagesGo()
    this.withNoneFree(work)
  }
  /** No page is free while `work` runs. Saved ones can leave. */
  withNoneFree(work: () => void): void {
    const free = this.w[Head.PAGES_LEFT]!
    this.w[Head.PAGES_LEFT] = 0
    try {
      work()
    } finally {
      this.w[Head.PAGES_LEFT]! += free
    }
  }
  isRight(what: string): void {
    this.folder.isRight(what)
  }
}
