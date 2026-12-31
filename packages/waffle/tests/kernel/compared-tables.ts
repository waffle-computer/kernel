/** Compares the tables of two systems, or of one before and after a call. Only numbers: nothing here belongs to a core. */
import {
  MAX_MEMORY_OBJECTS,
  MAX_PASSED_FILES,
  MEMORY_MAP_BASE,
  MEMORY_OBJECT_BASE,
  MemoryObject,
  PASSED_FILE_BASE,
  UNUSED_BASE,
} from "../../kernel/tables/regions.ts"
import {
  COMPUTED,
  DentryField as D,
  Head,
  InodeField as I,
  type Layout,
  PAGE_WORDS,
  PageField,
  PageState,
} from "../../kernel/tables/store.ts"
import { FileType } from "../../kernel/tables/files.ts"
import {
  HandleField as H,
  MAX_FILES,
  ModuleRows as features,
  SOCKET_BASE,
  TERMINAL_BASE,
} from "./core.ts"
import {
  BLOCK_BYTES,
  COMMAND_BASE,
  COMMAND_WORDS,
  F,
  FILE_BASE,
  FileKind,
  G,
  I as Pipe,
  M,
  MAX_MEMORIES,
  MAX_TERMINALS,
  MEMORY_BASE,
  MemoryState,
  MOST_PROCS,
  P,
  PIPE_BASE,
  PROC_BASE,
  ProcState,
  QUEUE_BASE,
  T,
  WORD_BYTES,
  WORKER_BASE,
} from "../../kernel/tables/layout.ts"
import { Kind } from "../../kernel/tables/kinds.ts"
import { MAX_SOCKETS, PassedFile, Socket } from "../../kernel/tables/rows.ts"
import { SocketState } from "../../kernel/tables/sockets.ts"
import { Y as TerminalRow } from "../../kernel/tables/terminal.ts"
import { STARTED_FIELDS } from "../../kernel/tables/commands.ts"
import type { KernelLayout } from "../../kernel/tables/memory.ts"
import type { World } from "./world.ts"

const { Fifo, FIFO_BASE, Lock, LOCK_BASE, LOCK_WAIT_BASE, MAX_FIFOS, MAX_LOCKS } = features
const MOST = 12
/** `INITIAL_TURN` in crates/kernel/abi/src/mappings.rs. */
const FIRST_TURN = 2
const upTo = (count: number): number[] => Array.from({ length: count }, (_, i) => i)
/** All tables, without the data blocks of the kernel. */
export interface Tables {
  readonly at: KernelLayout
  readonly kernel: Int32Array
  readonly store: Int32Array
  /** Those blocks of the kernel that have the rows of watches on files. */
  readonly watches: Int32Array[]
}
const BLOCK_WORDS = BLOCK_BYTES / WORD_BYTES
const { FileWatch, Watching, WATCHING_BASE } = features
/** So many rows were used, of which some may be free again. */
const watchWords = (kernel: Int32Array): number =>
  kernel[WATCHING_BASE + Watching.High]! * FileWatch.WORDS
function watchBlocks(words: Int32Array, at: KernelLayout): Int32Array[] {
  const count = Math.ceil(watchWords(words) / BLOCK_WORDS)
  const first = WATCHING_BASE + Watching.Blocks
  return Array.from(words.subarray(first, first + count), (block) => {
    const from = at.blockBytes / WORD_BYTES + (block - 1) * BLOCK_WORDS
    return words.subarray(from, from + BLOCK_WORDS)
  })
}
export function tablesOf({ words, at }: World): Tables {
  return {
    at,
    kernel: words.subarray(0, at.ringBytes / WORD_BYTES),
    store: words.subarray(at.base, at.base + at.page + at.pages * PAGE_WORDS),
    get watches() {
      return watchBlocks(words, at)
    },
  }
}
export function copyOf({ at, kernel, store, watches }: Tables): Tables {
  return {
    at,
    kernel: kernel.slice(),
    store: store.slice(),
    watches: watches.map((block) => block.slice()),
  }
}
/**
 * Puts every word of `from` there, also those of the blocks that it has. Whoever copies at each step keeps one copy, because to make
 * one takes longer than to fill it.
 */
export function copyInto(into: Tables, { kernel, store, watches }: Tables): void {
  into.kernel.set(kernel)
  into.store.set(store)
  // In a system these are the blocks that its tables name now. A copy may have had more or less of them.
  const blocks = into.watches
  for (const [i, block] of watches.entries()) {
    const own = blocks[i]
    if (own) own.set(block)
    else blocks.push(block.slice())
  }
  blocks.length = watches.length
}
let restored = 0
/** More than one call can add to a version word. */
const VERSIONS = 1 << 14
/**
 * Put the tables back. Version words go on, also those of rows that were free, so that nobody takes what it remembers from in
 * between for right.
 */
export function restore(into: Tables, from: Tables): void {
  copyInto(into, from)
  restored = (restored + VERSIONS) | 0
  const { at } = into
  into.store[Head.NAMES]! += restored
  into.store[Head.MOVED]! += restored
  for (let ino = 0; ino < at.inodes; ino++)
    into.store[at.inode + ino * I.WORDS + I.SEQ]! += restored
}

interface Table {
  readonly name: string
  readonly of: "kernel" | "store" | "watches"
  readonly from: number
  readonly rows: number
  readonly words: number
  /** Fields that mean nothing in a row which is free, as `isFree` says. */
  readonly idle?: readonly number[]
  /** Fields that mean nothing in one that is not. */
  readonly busy?: readonly number[]
  readonly isFree?: (table: Int32Array, row: number) => boolean
  /** Whether a field means nothing because of what else its row says. */
  readonly isUnused?: (table: Int32Array, row: number, field: number) => boolean
  /** Whether only one of the cores uses a field so, as the row says in one of the two systems. */
  readonly isOwn?: (table: Int32Array, row: number, field: number) => boolean
  /** Fields that hold a time of day, or a note that says nothing about the system. */
  readonly times?: readonly number[]
}
interface Feature extends Pick<Table, "name" | "words" | "isUnused"> {
  readonly first: number
  readonly count: number
  /** The field that is 0 in a free row. */
  readonly state: number
}
/** Who stands beside a watch among those with something to tell means nothing while it isn't one of them. */
const isNeighbourOfNone = (table: Int32Array, row: number, field: number): boolean =>
  (field === features.Watch.NextReady || field === features.Watch.PreviousReady) &&
  table[row + features.Watch.IsReady] === 0
/** Rows of what programs wait for like files. */
const FEATURES: readonly Feature[] = [
  {
    name: "memory object",
    first: MEMORY_OBJECT_BASE,
    words: MemoryObject.WORDS,
    count: MAX_MEMORY_OBJECTS,
    state: MemoryObject.Kind,
  },
  {
    name: "eventfd",
    first: features.EVENT_BASE,
    words: features.Event.WORDS,
    count: features.MAX_EVENTS,
    state: features.Event.State,
  },
  {
    name: "timerfd",
    first: features.TIMER_BASE,
    words: features.Timer.WORDS,
    count: features.MAX_TIMERS,
    state: features.Timer.State,
  },
  {
    name: "signalfd",
    first: features.SIGNAL_BASE,
    words: features.SignalFile.WORDS,
    count: features.MAX_SIGNAL_FILES,
    state: features.SignalFile.State,
  },
  {
    name: "epoll",
    first: features.EPOLL_BASE,
    words: features.Epoll.WORDS,
    count: features.MAX_EPOLLS,
    state: features.Epoll.State,
  },
  {
    name: "watch",
    first: features.WATCH_BASE,
    words: features.Watch.WORDS,
    count: features.MAX_WATCHES,
    state: features.Watch.Epoll,
    isUnused: isNeighbourOfNone,
  },
  {
    name: "inotify",
    first: features.INOTIFY_BASE,
    words: features.Inotify.WORDS,
    count: features.MAX_INOTIFY,
    state: features.Inotify.State,
  },
  {
    name: "process file",
    first: features.PROCESS_FILE_BASE,
    words: features.ProcessFile.WORDS,
    count: features.MAX_PROCESS_FILES,
    state: features.ProcessFile.Life,
  },
]
/** What a new file fills in. The other fields are as they have to be in a free inode already. */
export const IDLE_INODE = [
  I.UID,
  I.GID,
  I.NLINK,
  I.SIZE,
  I.SIZE + 1,
  I.ATIME,
  I.ATIME + 1,
  I.MTIME,
  I.MTIME + 1,
  I.CTIME,
  I.CTIME + 1,
  I.CONTENTS,
  I.CONTENTS + 1,
  I.VOLUME,
  I.AUX,
  I.NAMED,
  I.FILE,
  I.ABOVE,
  I.COOKIE,
]
/** What a Worker fills in while it has taken a page for a long write, except on the list for the disk. */
const IDLE_HELD = [
  PageField.NEXT,
  PageField.INODE,
  PageField.INDEX,
  PageField.PLACE,
  PageField.USED,
]
const isOnlyHeld = (state: number): boolean =>
  (state & PageState.HELD) !== 0 && (state & PageState.DIRTY) === 0
export const IDLE_NAME = Array.from({ length: D.WORDS }, (_, field) => field).filter(
  (field) => field !== D.PARENT && field !== D.NEXT,
)
/** What is on a list, in its order. One that goes round is broken, which the rules say, and here it ends where it begins again. */
function listFrom(first: number, nextOf: (one: number) => number): Set<number> {
  const listed = new Set<number>()
  for (let one = first; one > 0 && !listed.has(one); one = nextOf(one)) listed.add(one)
  return listed
}
/** Slots for names that nobody has. Those that hold the rest of a long name have no parent either, so only the list tells. */
export function freeNames({ at, store }: Tables): Set<number> {
  const free = new Set<number>()
  const nextOf = (d: number): number => store[at.dentry + d * D.WORDS + D.NEXT]!
  for (const d of listFrom(store[Head.DENTRY_FREE]!, nextOf)) free.add(at.dentry + d * D.WORDS)
  for (let d = store[Head.DENTRY_HIGH]!; d < at.dentries; d++) free.add(at.dentry + d * D.WORDS)
  return free
}
/** Where the pages begin that no file has. A change that was taken back may have left bytes in them, and those mean nothing. */
export function unusedPages({ at, store }: Tables): Set<number> {
  const wordOf = (page: number, field: PageField): number =>
    store[at.pageTable + page * PageField.WORDS + field]!
  const unused = new Set<number>()
  const add = (page: number): void => void unused.add(at.page + page * PAGE_WORDS)
  const nextOf = (page: number): number => wordOf(page, PageField.NEXT)
  for (const page of listFrom(store[Head.PAGE_FREE]!, nextOf)) add(page)
  for (let page = store[Head.PAGE_HIGH]!; page < at.pages; page++) add(page)
  // These are still on the list for the disk.
  for (let page = 1; page < store[Head.PAGE_HIGH]!; page++)
    if (wordOf(page, PageField.STATE) & PageState.DROPPED) add(page)
  return unused
}
/**
 * A page says which one follows it on a list, also when it isn't on that list any more. One that no file has any more, and that the
 * disk still waits for, says of which it was.
 */
export function clearOldLinks({ at, store }: Tables): void {
  const wordOf = (page: number, field: PageField): number =>
    at.pageTable + page * PageField.WORDS + field
  const clearBeside = (heads: readonly Head[], link: PageField): void => {
    const nextOf = (page: number): number => store[wordOf(page, link)]!
    const lists = heads.map((head) => listFrom(store[head]!, nextOf))
    for (let page = 1; page < at.pages; page++)
      if (!lists.some((listed) => listed.has(page))) store[wordOf(page, link)] = 0
  }
  clearBeside([Head.PAGE_AGAIN], PageField.AGAIN)
  clearBeside([Head.PAGE_FREE, Head.DIRTY_PAGES], PageField.NEXT)
  for (let page = 1; page < at.pages; page++)
    if (store[wordOf(page, PageField.STATE)]! & PageState.DROPPED)
      store[wordOf(page, PageField.INODE)] = store[wordOf(page, PageField.INDEX)] = 0
}
/**
 * Free handles say what they were when they were in use, and only TypeScript takes one for a call that works on a file by its name. When
 * the list was empty that is the next one after all that were ever used, and it is the last of the list from then on.
 */
export function clearFreeHandles({ at, store }: Tables): void {
  const rowOf = (handle: number): number => at.handle + handle * H.WORDS
  const nextOf = (handle: number): number => store[rowOf(handle) + H.NEXT]!
  const free = Array.from(listFrom(store[Head.HANDLE_FREE]!, nextOf))
  for (; free.length > 0 && free.at(-1) === store[Head.HANDLE_HIGH]! - 1; free.pop())
    store[Head.HANDLE_HIGH]!--
  for (let handle = store[Head.HANDLE_HIGH]!; handle < at.handles; handle++)
    store.fill(0, rowOf(handle), rowOf(handle) + H.WORDS)
  store[Head.HANDLE_FREE] = free[0] ?? 0
  free.forEach((handle, i) => {
    store.fill(0, rowOf(handle), rowOf(handle) + H.WORDS)
    store[rowOf(handle) + H.NEXT] = free[i + 1] ?? 0
  })
  // One in use still says which came after it in the list.
  const isFree = new Set(free)
  for (let handle = 1; handle < store[Head.HANDLE_HIGH]!; handle++)
    if (!isFree.has(handle)) store[rowOf(handle) + H.NEXT] = 0
}
/**
 * By which name a file was opened. Only Rust notes that, for `/proc/PID/fd/N`. The core in TypeScript says any name of the file, as it
 * always did, because it goes when the last call is in Rust. `core/repaired.ts` and `core/terminal-names.ts` have the cases for it.
 */
export function clearOpenedNames({ at, store, kernel: words }: Tables): void {
  for (let row = FILE_BASE; row < FILE_BASE + MAX_FILES * F.WORDS; row += F.WORDS)
    if (words[row + F.Kind] === Kind.TERMINAL) words[row + F.Aux] = 0
  for (let handle = 1; handle < store[Head.HANDLE_HIGH]!; handle++) {
    const row = at.handle + handle * H.WORDS
    const ino = store[row + H.INODE]!
    // Of a file of `/proc` this word says how far somebody has read.
    if (ino < COMPUTED && !isDirectoryIn(store, at, ino)) store[row + H.DIR_AT] = 0
  }
}
/** TypeScript synthesizes mode 0777. Keep all changes and the TCP queue visible. */
export function clearSocketDefaults(words: Int32Array): void {
  const socketMode = (FileType.SOCKET << 16) | 0o777
  for (let socket = 0; socket < MAX_SOCKETS; socket++) {
    const mode = SOCKET_BASE + socket * Socket.WORDS + Socket.Mode
    if (words[mode] === socketMode) words[mode] = 0
  }
}
/** TypeScript has no pipe attributes. Compare the initial values as zero, leaving later changes visible. */
export function clearPipeDefaults({ kernel: words, at }: Pick<Tables, "kernel" | "at">): void {
  const initial = (FileType.FIFO << 16) | 0o600
  for (let pipe = 0; pipe < at.pipes; pipe++) {
    const row = PIPE_BASE + pipe * Pipe.WORDS
    if (words[row + Pipe.Mode] !== initial) continue
    const same = (offset: number): boolean =>
      words[row + offset] === words[row + Pipe.Accessed] &&
      words[row + offset + 1] === words[row + Pipe.Accessed + 1]
    if (same(Pipe.Modified) && same(Pipe.Changed))
      words.fill(0, row + Pipe.Accessed, row + Pipe.Mode + 1)
  }
}
/** The modes of terminals. Only Rust has them, see `core/terminal-names.ts`. TypeScript goes before it would need them. */
export function clearTerminalModes(words: Int32Array): void {
  for (let terminal = 0; terminal < MAX_TERMINALS; terminal++)
    words[TERMINAL_BASE + terminal * T.WORDS + TerminalRow.Mode] = 0
}
/** A memory that nobody maps a file into is in its first turn. Only Rust counts turns, because TypeScript has no mapped files. */
export function clearFirstTurns(words: Int32Array): void {
  for (let row = MEMORY_BASE; row < MEMORY_BASE + MAX_MEMORIES * M.WORDS; row += M.WORDS)
    if (words[row + M.Turn] === FIRST_TURN) words[row + M.Turn] = 0
}
/**
 * Rust notes already when it takes the lock from a Worker that has ended that this one may have left a memory half written, and takes
 * the note back in the burial. TypeScript never says so. This is for the time in between only: a burial has to leave nothing.
 */
export function clearUntilBurial(words: Int32Array, worker: number): void {
  const [word, bit] = [M.Lost + (worker >>> 5), 1 << (worker & 31)]
  for (let row = MEMORY_BASE; row < MEMORY_BASE + MAX_MEMORIES * M.WORDS; row += M.WORDS) {
    if ((words[row + word]! & bit) === 0) continue
    words[row + word] = words[row + word]! & ~bit
    words[row + M.Torn] = 0
  }
}
const isDirectoryIn = (store: Int32Array, at: Layout, ino: number): boolean =>
  ino > 0 && ino < COMPUTED && store[at.inode + ino * I.WORDS + I.MODE]! >>> 16 === FileType.DIR
/** Where an open directory was listed last is only a hint, and TypeScript stores it in no step. */
export function clearListHints({ at, store }: Tables): void {
  for (let handle = 1; handle < at.handles; handle++)
    store[at.handle + handle * H.WORDS + H.DIR_AT] = 0
}
/**
 * Bytes behind the end of a file mean nothing either, and whoever makes it longer clears them first. A page that a write gave back
 * half full can have some.
 */
function tailsOf({ at, store }: Tables): readonly Uint8Array[] {
  const PAGE_BYTES = PAGE_WORDS * WORD_BYTES
  const bytes = new Uint8Array(store.buffer, store.byteOffset, store.byteLength)
  const numbers = new Float64Array(store.buffer, store.byteOffset, store.length >> 1)
  const tails: Uint8Array[] = []
  for (let page = 1; page < store[Head.PAGE_HIGH]!; page++) {
    const row = at.pageTable + page * PageField.WORDS
    const [ino, index] = [store[row + PageField.INODE]!, store[row + PageField.INDEX]!]
    if (ino <= 0 || index < 0) continue
    const size = numbers[(at.inode + ino * I.WORDS + I.SIZE) / 2]!
    const used = Math.min(Math.max(size - index * PAGE_BYTES, 0), PAGE_BYTES)
    const start = (at.page + page * PAGE_WORDS) * WORD_BYTES
    tails.push(bytes.subarray(start + used, start + PAGE_BYTES))
  }
  return tails
}
export function clearBehindEnds(tables: Tables): void {
  for (const tail of tailsOf(tables)) tail.fill(0)
}
const CLEAR = new Uint8Array(PAGE_WORDS * WORD_BYTES)
/** At most a page. */
function isClear(bytes: Uint8Array): boolean {
  if (typeof Buffer === "undefined") return bytes.every((byte) => byte === 0)
  return Buffer.compare(bytes, CLEAR.subarray(0, bytes.length)) === 0
}
/** The left and the right one of two systems, each until another copy takes its place. */
enum Which {
  LEFT,
  RIGHT,
}
const cut: Tables[] = []
/**
 * Whoever compares does so at each step of a call, and a process that already keeps some gigabytes takes as much again for such
 * copies before the engine frees one.
 */
function withoutTails(tables: Tables, which = Which.LEFT): Tables {
  if (tailsOf(tables).every(isClear)) return tables
  const copy = { ...inPlaceOf(cut[which], tables), at: tables.at }
  cut[which] = copy
  clearBehindEnds(copy)
  return copy
}
function inPlaceOf(before: Tables | undefined, tables: Tables): Tables {
  const { kernel, store } = tables
  if (before?.kernel.length !== kernel.length || before.store.length !== store.length)
    return copyOf(tables)
  copyInto(before, tables)
  return before
}
const PAGE_FIELDS = upTo(PAGE_WORDS)
/** Whoever gets the row of a process next writes what `/proc` tells about it anew. */
const hasNoProcess = (table: Int32Array, row: number): boolean =>
  table[PROC_BASE + ((row - COMMAND_BASE) / COMMAND_WORDS) * P.WORDS + P.State] === ProcState.Free
/** What is behind the name of a socket. */
const isBehindName = (table: Int32Array, row: number, field: number): boolean =>
  field < Socket.PendingFirst &&
  field >= Socket.Name + Math.ceil(table[row + Socket.NameLength]! / WORD_BYTES)
/**
 * `Own` says who made these, whom a FIFO has met, or what a file in a folder of the computer is. In the row of any other file it is what
 * the last one has left there.
 */
const WITH_OWN: readonly number[] = [
  FileKind.PipeRead,
  FileKind.PipeWrite,
  Kind.SOCKET,
  Kind.FIFO,
  Kind.FOLDER,
]
const isLeftByAnother = (table: Int32Array, row: number, field: number): boolean =>
  field === F.Own && !WITH_OWN.includes(table[row + F.Kind]!)
/**
 * Rust has a closed file of a folder of the computer on a list until the host has heard of it, and its row still says so once it is
 * free. TypeScript tells the host while it closes the file.
 */
const wasOnList = (table: Int32Array, row: number, field: number): boolean =>
  (field === F.Target || field === F.Own) &&
  table[row + F.Kind] === FileKind.Free &&
  table[row + F.Own]! < 0
/** Of the head: when the lock was used and who lost it, for the message when it was misused. Only TypeScript notes that. */
const LOCK_NOTES = [Head.WORK_AT, Head.STOP_AT, Head.LOST_BY, Head.LOST_TO, Head.LOST_AT]
/** Of the head: how often something changed on names, and where. It only has to be even while nothing changes. */
function isVersion(at: Layout, word: number): boolean {
  if (word === Head.NAMES || word === Head.MOVED) return true
  return word >= at.inode && word < at.dentry && (word - at.inode) % I.WORDS === I.SEQ
}
const versionsIn = (at: Layout): readonly number[] =>
  [Head.NAMES as number, Head.MOVED].concat(
    Array.from({ length: at.inodes }, (_, ino) => at.inode + ino * I.WORDS + I.SEQ),
  )
/** Each try begins with other numbers there, see `restore`. */
export function clearVersions({ kernel, store, at }: Tables): void {
  // The first word of what `/proc` tells about a process.
  const commands = upTo(at.processes).map((slot) => COMMAND_BASE + slot * COMMAND_WORDS)
  clearEven(store, versionsIn(at))
  clearEven(kernel, commands)
}
function clearEven(table: Int32Array, words: readonly number[]): void {
  for (const word of words) if ((table[word]! & 1) === 0) table[word] = 0
}

/**
 * Takes what waits for the first thread alone for what waits for its process. In Rust that is told apart, as on Linux, and in
 * TypeScript only while there is a second thread. `core/repaired.ts` has the cases for it.
 */
export function joinWaiting({ kernel: words, at }: Tables): void {
  for (let slot = 0; slot < at.processes; slot++) {
    const row = PROC_BASE + slot * P.WORDS
    if (words[row + P.Home] !== slot) continue
    words[row + P.Shared]! |= words[row + P.Pending]!
    words[row + P.Pending] = 0
  }
}

/** Only a row that differs asks for some things, and most have none. */
function once<T>(make: () => T): () => T {
  let made: T | undefined
  return () => (made ??= make())
}
/** So many words are compared in one go. */
const STRETCH = 65536
/** Where words differ, the next one that does is often as near as this. */
const NEAR = 64
/** Whether both are the same there. Without `Buffer`, as in a browser, nobody knows it yet. */
function isSame(one: Int32Array, two: Int32Array, from: number, end: number): boolean {
  if (typeof Buffer === "undefined") return false
  const bytes = ({ buffer, byteOffset }: Int32Array): Buffer =>
    Buffer.from(buffer, byteOffset + from * WORD_BYTES, (end - from) * WORD_BYTES)
  return Buffer.compare(bytes(one), bytes(two)) === 0
}
/** The first word from `from` on that differs, or `end`. Nearly all of them are the same, so a long test spends its time here. */
export function nextDifference(
  one: Int32Array,
  two: Int32Array,
  from: number,
  end: number,
): number {
  let stop = Math.min(end, from + NEAR)
  let word = from
  while (word < end) {
    while (word < stop && one[word] === two[word]) word++
    if (word < stop) return word
    stop = Math.min(end, word + STRETCH)
    if (isSame(one, two, word, stop)) word = stop
  }
  return end
}

/** The rows of watches on files that were used, one behind the other, and zeros up to `length` words. */
function watchRows({ kernel, watches }: Tables, length = watchWords(kernel)): Int32Array {
  const rows = new Int32Array(length)
  for (const [i, block] of watches.entries()) {
    const from = i * BLOCK_WORDS
    rows.set(block.subarray(0, Math.max(0, watchWords(kernel) - from)), from)
  }
  return rows
}
/** Where a word of these rows is. */
export const watchAt = (
  { watches }: Tables,
  word: number,
): readonly [block: Int32Array | undefined, at: number] => [
  watches[Math.floor(word / BLOCK_WORDS)],
  word % BLOCK_WORDS,
]
/** What is in the tables of a system, and which words mean nothing in them. `used` and `pages`: so many words of watches and pages are looked at. */
export function rulesFor(
  tables: Tables,
  used = watchWords(tables.kernel),
  pages = tables.store[Head.PAGE_HIGH]!,
): readonly Table[] {
  const { at } = tables
  const [free, unused] = [once(() => freeNames(tables)), once(() => unusedPages(tables))]
  return [
    {
      name: "globals",
      of: "kernel",
      from: 0,
      rows: 1,
      words: G.WORDS,
      idle: [G.FileHint, G.PipeHint],
      isFree: () => true,
    },
    // Who gets the row next clears its descriptors up to the highest one that was used.
    {
      name: "process",
      of: "kernel",
      from: PROC_BASE,
      rows: at.processes,
      words: P.WORDS,
      idle: upTo(P.WORDS),
      isFree: (table, row) => table[row + P.State] === ProcState.Free,
    },
    {
      name: "file",
      of: "kernel",
      from: FILE_BASE,
      rows: MAX_FILES,
      words: F.WORDS,
      idle: [F.Refs, F.Flags, F.Target, F.Aux, F.Own],
      isFree: (table, row) => table[row + F.Kind] === FileKind.Free,
      isUnused: isLeftByAnother,
      isOwn: wasOnList,
    },
    {
      name: "pipe",
      of: "kernel",
      from: PIPE_BASE,
      rows: at.pipes,
      words: Pipe.WORDS,
      idle: upTo(Pipe.WORDS),
      // Who copies its bytes right now. It takes nothing out before it asks again.
      busy: [Pipe.Shown],
      isFree: (table, row) => table[row + Pipe.State] === 0,
    },
    {
      name: "workers and blocks",
      of: "kernel",
      from: WORKER_BASE,
      rows: 1,
      words: TERMINAL_BASE - WORKER_BASE,
    },
    {
      name: "terminal",
      of: "kernel",
      from: TERMINAL_BASE,
      rows: MAX_TERMINALS,
      words: T.WORDS,
      idle: upTo(T.WORDS),
      isFree: (table, row) => table[row + T.State] === 0,
    },
    {
      name: "memories",
      of: "kernel",
      from: MEMORY_BASE,
      rows: MAX_MEMORIES,
      words: M.WORDS,
      // A new row begins with a turn. The rest of a free row stays as it was.
      idle: [M.Turn],
      isFree: (table, row) => table[row + M.State] === MemoryState.None,
    },
    {
      name: "queue",
      of: "kernel",
      from: QUEUE_BASE,
      rows: 1,
      words: COMMAND_BASE - QUEUE_BASE,
    },
    {
      name: "command",
      of: "kernel",
      from: COMMAND_BASE,
      rows: MOST_PROCS,
      words: COMMAND_WORDS,
      times: STARTED_FIELDS,
      idle: upTo(COMMAND_WORDS),
      isFree: hasNoProcess,
    },
    ...FEATURES.map(({ name, first, words, count, state, isUnused }) => ({
      name,
      of: "kernel" as const,
      from: first,
      rows: count,
      words,
      idle: upTo(words),
      isFree: (table: Int32Array, row: number) => table[row + state] === 0,
      isUnused,
    })),
    {
      name: "socket",
      of: "kernel",
      from: SOCKET_BASE,
      rows: MAX_SOCKETS,
      words: Socket.WORDS,
      idle: upTo(Socket.WORDS),
      isFree: (table, row) => table[row + Socket.State] === SocketState.FREE,
      isUnused: isBehindName,
    },
    {
      name: "lock",
      of: "kernel",
      from: LOCK_BASE,
      rows: MAX_LOCKS,
      words: Lock.WORDS,
      idle: upTo(Lock.WORDS),
      isFree: (table, row) => table[row + Lock.Kind] === 0,
    },
    {
      name: "waiting for locks",
      of: "kernel",
      from: LOCK_WAIT_BASE,
      rows: 1,
      words: FIFO_BASE - LOCK_WAIT_BASE,
    },
    {
      name: "FIFO",
      of: "kernel",
      from: FIFO_BASE,
      rows: MAX_FIFOS,
      words: Fifo.WORDS,
      idle: [Fifo.Pipe],
      isFree: (table, row) => table[row + Fifo.Inode] === 0,
    },
    {
      name: "watches on files",
      of: "kernel",
      from: features.WATCHING_BASE,
      rows: 1,
      words: features.NETWORK_BASE - features.WATCHING_BASE,
    },
    {
      name: "network and apps",
      of: "kernel",
      from: features.NETWORK_BASE,
      rows: 1,
      words: features.PROCESS_FILE_BASE - features.NETWORK_BASE,
    },
    {
      name: "after the process files",
      of: "kernel",
      from: features.PROCESS_FILES_OPEN,
      rows: 1,
      words: MEMORY_OBJECT_BASE - features.PROCESS_FILES_OPEN,
    },
    {
      name: "after the memory objects",
      of: "kernel",
      from: MEMORY_MAP_BASE,
      rows: 1,
      words: PASSED_FILE_BASE - MEMORY_MAP_BASE,
    },
    {
      name: "passed file",
      of: "kernel",
      from: PASSED_FILE_BASE,
      rows: MAX_PASSED_FILES,
      words: PassedFile.WORDS,
      idle: [PassedFile.Next, PassedFile.From, PassedFile.Until],
      isFree: (table, row) => table[row + PassedFile.File] === 0,
    },
    {
      name: "after the passed files",
      of: "kernel",
      from: UNUSED_BASE,
      rows: 1,
      words: PROC_BASE - UNUSED_BASE,
    },
    {
      name: "watch on a file",
      of: "watches",
      from: 0,
      rows: used / FileWatch.WORDS,
      words: FileWatch.WORDS,
      idle: [FileWatch.Number, FileWatch.Inode, FileWatch.Mask, FileWatch.NextHere],
      isFree: (table, row) => table[row + FileWatch.Owner] === 0,
    },
    {
      name: "store head",
      of: "store",
      from: 0,
      rows: 1,
      words: at.undo,
      times: LOCK_NOTES,
      idle: [Head.CHANGES, Head.DISK_WAKE, Head.LATEST, Head.LATEST + 1],
      isFree: () => true,
    },
    { name: "bucket", of: "store", from: at.buckets, rows: at.bucketMask + 1, words: 1 },
    {
      name: "inode",
      of: "store",
      from: at.inode,
      rows: at.inodes,
      words: I.WORDS,
      idle: IDLE_INODE,
      isFree: (table, row) => table[row + I.MODE] === 0,
    },
    {
      name: "dentry",
      of: "store",
      from: at.dentry,
      rows: at.dentries,
      words: D.WORDS,
      idle: IDLE_NAME,
      isFree: (_store, row) => free().has(row),
    },
    {
      name: "handle",
      of: "store",
      from: at.handle,
      rows: at.handles,
      words: H.WORDS,
      idle: [H.FLAGS, H.OWNER, H.FLOCK, H.DIR_AT, H.POSITION, H.POSITION + 1],
      busy: [H.NEXT],
      isFree: (table, row) => table[row + H.INODE] === 0,
    },
    {
      name: "page entry",
      of: "store",
      from: at.pageTable,
      rows: at.pages,
      words: PageField.WORDS,
      idle: IDLE_HELD,
      busy: [PageField.USED],
      isFree: (table, row) => isOnlyHeld(table[row + PageField.STATE]!),
    },
    {
      name: "page",
      of: "store",
      from: at.page,
      rows: pages,
      words: PAGE_WORDS,
      idle: PAGE_FIELDS,
      isFree: (_store, row) => unused().has(row),
    },
  ]
}
/** A word that differs. `word` is counted from the first one of `of`. */
export interface Difference {
  readonly of: "kernel" | "store" | "watches"
  readonly word: number
  readonly one: number
  readonly two: number
  /** By table, row and place. */
  readonly text: string
}
/**
 * Every word that differs. `undone`: one of them is what an undo left. Then words that nobody looks at may differ, because a
 * change need not note those: fields of free rows, where to look for one, how often the disk was told, a time that was taken and
 * not used, and who was about to read from a pipe.
 */
export const differences = (left: Tables, right: Tables, undone = false): string[] =>
  differentWords(left, right, undone).map(({ text }) => text)
export const isAlike = (one: Int32Array, two: Int32Array): boolean =>
  one.length === two.length && nextDifference(one, two, 0, one.length) === one.length
/** Word for word, which is soon found out. */
export const areAlike = (left: Tables, right: Tables): boolean =>
  isAlike(left.kernel, right.kernel) &&
  isAlike(left.store, right.store) &&
  isAlike(watchRows(left), watchRows(right))
export function differentWords(
  left: Tables,
  right: Tables,
  undone = false,
  most = MOST,
): Difference[] {
  if (areAlike(left, right)) return []
  // Of the bytes behind the end of a file some may be cleared by now.
  const [a, b] = undone ? [withoutTails(left), withoutTails(right, Which.RIGHT)] : [left, right]
  const { at } = a
  const used = Math.max(watchWords(a.kernel), watchWords(b.kernel))
  const [watchesA, watchesB] = [watchRows(a, used), watchRows(b, used)]
  const pages = Math.max(a.store[Head.PAGE_HIGH]!, b.store[Head.PAGE_HIGH]!)
  const [rulesA, rulesB] = [rulesFor(a, used, pages), rulesFor(b, used, pages)]
  const bad: Difference[] = []
  for (const [i, rule] of rulesA.entries()) {
    const { name, of, from, rows, words, isOwn, times } = rule
    const [one, two] = of === "watches" ? [watchesA, watchesB] : [a[of], b[of]]
    const end = from + rows * words
    const next = (word: number): number => nextDifference(one, two, word, end)
    for (let word = next(from); word < end && bad.length < most; word = next(word + 1)) {
      if (of === "store" && isVersion(at, word) && ((one[word]! | two[word]!) & 1) === 0) continue
      const field = (word - from) % words
      const row = word - field
      if (times?.includes(field)) continue
      if (isOwn?.(one, row, field) || isOwn?.(two, row, field)) continue
      if (undone && isLeftInBoth([rule, one], [rulesB[i]!, two], row, field)) continue
      const text = `${name} ${(row - from) / words}, word ${field}: ${one[word]} and ${two[word]}`
      bad.push({ of, word, one: one[word]!, two: two[word]!, text })
    }
  }
  return bad
}
/** The fields in which an undo may leave something, because they mean nothing in a row that is free, or in one that isn't. */
function idleIn({ idle, busy, isFree }: Table, table: Int32Array, row: number): readonly number[] {
  if (!isFree) return []
  return (isFree(table, row) ? idle : busy) ?? []
}
function isLeftInBoth(
  [rule, one]: readonly [Table, Int32Array],
  [other, two]: readonly [Table, Int32Array],
  row: number,
  field: number,
): boolean {
  if (rule.isUnused?.(one, row, field) && other.isUnused?.(two, row, field)) return true
  if (rule.isFree?.(one, row) !== other.isFree?.(two, row)) return false
  return idleIn(rule, one, row).includes(field)
}
/**
 * The words at which `differentWords` looks, and zeros for all others. It finds something in two systems just when these aren't the
 * same, so one system alone can be compared with what is written down of it. They take the place of `room`, if there is one.
 */
export function comparedWords(tables: Tables, undone = false, room?: Tables): Tables {
  const { at, kernel, store, watches } = undone ? withoutTails(tables) : tables
  const from = { kernel, store, watches: watchRows({ at, kernel, store, watches }) }
  const into = {
    kernel: cleared(kernel.length, room?.kernel),
    store: cleared(store.length, room?.store),
    watches: new Int32Array(watches.length * BLOCK_WORDS),
  }
  for (const rule of rulesFor({ at, kernel, store, watches }))
    keepWords(rule, from[rule.of], into[rule.of], undone)
  clearEven(into.store, versionsIn(at))
  const blocks = watches.map((_, i) =>
    into.watches.subarray(i * BLOCK_WORDS, (i + 1) * BLOCK_WORDS),
  )
  return { at, kernel: into.kernel, store: into.store, watches: blocks }
}
const cleared = (length: number, room?: Int32Array): Int32Array =>
  room?.length === length ? room.fill(0) : new Int32Array(length)
function keepWords(rule: Table, table: Int32Array, into: Int32Array, undone: boolean): void {
  const { from, rows, words, times = [], isUnused, isOwn } = rule
  const end = from + rows * words
  into.set(table.subarray(from, end), from)
  const skips = [isOwn, undone ? isUnused : undefined].filter((skip) => skip !== undefined)
  if (!undone && skips.length === 0 && times.length === 0) return
  const fields = skips.length > 0 ? upTo(words) : []
  for (let row = from; row < end; row += words) {
    for (const field of times) into[row + field] = 0
    if (undone) for (const field of idleIn(rule, table, row)) into[row + field] = 0
    for (const field of fields)
      if (skips.some((skip) => skip(table, row, field))) into[row + field] = 0
  }
}
