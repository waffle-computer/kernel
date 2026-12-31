/** A system with one version of the kernel's core, in which a case is tried. */
import { setProcessWord } from "../processes.ts"
import { BLOCK_BASE, HandleField, ModuleRows, TERMINAL_BASE } from "../core.ts"
import {
  BLOCK_BYTES,
  Futex,
  G,
  MAX_TERMINALS,
  MAX_WORKERS,
  P,
  PROC_BASE,
  ProcState,
  QUEUE_BASE,
  SMALL_PIPE_BYTES,
  T,
  W,
  WORD_BYTES,
  WORKER_BASE,
} from "../../../kernel/tables/layout.ts"
import {
  COMPUTED,
  DentryField,
  DentryFlag,
  Head,
  InodeField,
  LoadField,
  LoadState,
  NAME_REMOVED,
  stayBit,
  stayWord,
} from "../../../kernel/tables/store.ts"
import { FileType } from "../../../kernel/tables/files.ts"
import { Flow, L as LineWord, RINGS, Y as TerminalRow } from "../../../kernel/tables/terminal.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import {
  areAlike,
  clearFreeHandles,
  clearListHints,
  clearOpenedNames,
  clearFirstTurns,
  clearUntilBurial,
  clearPipeDefaults,
  clearSocketDefaults,
  clearTerminalModes,
  clearOldLinks,
  clearVersions,
  copyInto,
  copyOf,
  isAlike,
  joinWaiting,
  restore,
  type Tables,
  tablesOf,
} from "../compared-tables.ts"
import "../../../kernel/core-install.ts"
import {
  type Answering,
  answering,
  broken,
  clock,
  endInterruptedCut,
  inOneMoment,
  makeWorld,
  newWorker,
  OTHER,
  WORKER,
  type World,
} from "../world.ts"
import { type Case, prepareWith } from "./case.ts"
import { dropNotedEnds } from "../how-it-ends.ts"
import { Ended, Program } from "./program.ts"
import { closeOrphans, comparisonFiles } from "../in-typescript.ts"
import { comparisonKernel } from "../host-reply.ts"
import { closePreparedProgram } from "../program-files.ts"
import { orphansOf } from "../audit/handles.ts"
import { auditFeatures } from "../audit/features.ts"
import { NOBODY_GOES_ON } from "../audit/processes.ts"

export interface Version {
  readonly name: string
  readonly core: Answering
  /** Faults that a test introduces after the surviving Worker has recovered the tables. */
  readonly afterMend?: (world: World) => void
  /** How many calls it has answered itself so far. Not there for a version that never leaves one to the other. */
  readonly answered?: () => number
}
/** One way in which a case runs, and what it is called in the answers. `isShared`: the program has threads, so its memory is of the other kind. */
export interface Way {
  readonly name: string
  readonly isDurable: boolean
  readonly isShared: boolean
}
export const WAYS: readonly Way[] = [
  { name: "", isDurable: false, isShared: false },
  { name: "with threads", isDurable: false, isShared: true },
  { name: "with a disk", isDurable: true, isShared: false },
]
export const waysOf = ({ needsThreads }: Case): readonly Way[] =>
  WAYS.filter(({ isShared }) => isShared || !needsThreads)
/** When the tables are made, and when the call comes. Far enough apart for both words of a time to differ. */
export const THEN = 1_700_000_000_000
export const NOW = THEN + 1_000_000_001
/** No more than the cases need, because all tables are compared after each step. */
const PAGES = 64
const PROCESSES = 48
/** Files in memory at the same time. */
const ROWS = 512
/** Counters that say how much work it was, and nothing about the system. */
const COUNTERS = [G.OverWake, G.Demand, G.LocksRecovered, G.UpdatesUndone, G.WordsUndone]

/** How often a thread was woken, and what its call on a terminal keeps for the next step. TypeScript keeps that in the Worker. */
// Only Rust remembers which list the call joined, and which signals of its group a child gets that is being made. What such a child
// has is compared. TypeScript rechecks O_NONBLOCK on unrelated wakes.
const OF_A_THREAD = [P.Wake, P.TtyUntil, P.TtyUntil + 1, P.TtyCall, P.WaitList, P.Meanwhile]

/**
 * The tables without what the versions need not have in common: how often somebody was woken, the time of day, where a thread has waited
 * for a word that doesn't any more, why somebody had to end who has ended, where the bytes for a start are that brings none, what is
 * left of a step that is over, what free files and handles say, by which name a file was
 * opened, the modes of terminals, a question for the disk that nobody has asked yet, and how many changes the call was. TypeScript
 * frees a file in a change of its own, after the one that takes its last name. They go to `into`, when somebody has room for them: to
 * make some takes five times as long.
 */
export function comparable(live: Tables, into?: Tables): Tables {
  const tables = into ?? copyOf(live)
  if (into) copyInto(into, live)
  const { kernel: words, at } = tables
  for (let slot = 0; slot < at.processes; slot++) {
    const row = PROC_BASE + slot * P.WORDS
    for (const word of OF_A_THREAD) words[row + word] = 0
    if (words[row + P.Futex] !== Futex.Waiting)
      words[row + P.FutexAt] = words[row + P.FutexTurn] = 0
    if (words[row + P.State] === ProcState.Zombie) words[row + P.Kill] = 0
    if (words[row + P.JobBytes] === 0) words[row + P.JobBlock] = 0
  }
  dropNotedEnds(words, at.processes)
  for (let worker = 0; worker < MAX_WORKERS; worker++) {
    const row = WORKER_BASE + worker * W.WORDS
    words[row + W.Wake] = 0
    words.fill(0, row + W.Woken, row + W.Ran)
  }
  for (let terminal = 0; terminal < MAX_TERMINALS; terminal++) {
    const row = TERMINAL_BASE + terminal * T.WORDS
    // Whoever takes a free row fills it anew. Only its lists of who waits are always right.
    if (words[row + T.State] === 0) words.fill(0, row, row + TerminalRow.ReadWait)
    const rules = row + T.Rules
    // While output runs, the rules begin each time with a new mark.
    if (words[rules + LineWord.Flow] === Flow.RUNNING)
      words.fill(0, rules + LineWord.MarkAt, rules + LineWord.MarkOrigin + 1)
  }
  words.fill(0, QUEUE_BASE, QUEUE_BASE + at.processes)
  for (const word of COUNTERS) words[word] = 0
  clearNotAsked(tables)
  clearFreeHandles(tables)
  clearOpenedNames(tables)
  clearPipeDefaults(tables)
  clearSocketDefaults(words)
  clearTerminalModes(words)
  clearFirstTurns(words)
  clearOldLinks(tables)
  tables.store[Head.CHANGES] = 0
  clearVersions(tables)
  joinWaiting(tables)
  return tables
}

const LINE_ENDS = RINGS.lines * WORD_BYTES
/** The rings of a terminal, one behind the other in its block, and the words that say what is in them. */
const RINGS_AT = [
  { from: 0, bytes: LINE_ENDS, tail: LineWord.LineTail, head: LineWord.LineHead, unit: WORD_BYTES },
  { from: LINE_ENDS, bytes: RINGS.raw, tail: LineWord.RawTail, head: LineWord.RawHead, unit: 1 },
  {
    from: LINE_ENDS + RINGS.raw,
    bytes: RINGS.read,
    tail: LineWord.ReadTail,
    head: LineWord.EditHead,
    unit: 1,
  },
  {
    from: LINE_ENDS + RINGS.raw + RINGS.read,
    bytes: RINGS.out,
    tail: LineWord.OutTail,
    head: LineWord.OutHead,
    unit: 1,
  },
] as const

/** What a call has written down of a question, before the word that asks it. The next question writes over that. */
function clearNotAsked({ store, at }: Tables): void {
  for (let row = Head.LOADS; row < at.undo; row += LoadField.WORDS)
    if (store[row + LoadField.STATE] === LoadState.NONE)
      store.fill(0, row + LoadField.INODE, row + LoadField.ERRNO)
}
/**
 * Open files that note a name which is neither theirs nor gone. `clearOpenedNames` takes the names away before the versions are
 * compared, so this looks at them after each step. TypeScript opens some files for Rust, and notes 0.
 */
function wrongNames({ store, at }: Tables): string[] {
  const wrong: string[] = []
  for (let handle = 1; handle < store[Head.HANDLE_HIGH]!; handle++) {
    const row = at.handle + handle * HandleField.WORDS
    const [ino, name] = [store[row + HandleField.INODE]!, store[row + HandleField.DIR_AT]!]
    if (ino <= 0 || ino >= COMPUTED || name === 0 || (name & NAME_REMOVED) !== 0) continue
    if (store[at.inode + ino * InodeField.WORDS + InodeField.MODE]! >>> 16 === FileType.DIR)
      continue
    const entry = at.dentry + name * DentryField.WORDS
    const isGone =
      store[entry + DentryField.PARENT] === 0 ||
      (store[entry + DentryField.LENGTH]! & DentryFlag.GONE) !== 0
    if (isGone || store[entry + DentryField.CHILD] !== ino)
      wrong.push(
        `handle ${handle} says that file ${ino} was opened by name ${name}, which is not its own`,
      )
  }
  return wrong
}
/** Files whose rows have to stay although nobody watches them any more. No row would ever leave memory again. */
function wrongStays({ store, at, watches }: Tables): string[] {
  const { FileWatch } = ModuleRows
  const watched = new Set<number>()
  for (const block of watches)
    for (let row = 0; row < block.length; row += FileWatch.WORDS)
      if (block[row + FileWatch.Owner] !== 0) watched.add(block[row + FileWatch.Inode]!)
  const rows = Array.from({ length: at.inodes }, (_, ino) => ino)
  return rows
    .filter((ino) => (store[stayWord(at, ino)]! & stayBit(ino)) !== 0 && !watched.has(ino))
    .map((ino) => `file ${ino} has to stay, and nobody watches it`)
}
/** More than any system has counted when it begins. An odd number says that somebody is in the middle of a change. */
const COUNTED = 1000
/**
 * How many changes the first files take is up to the core that makes them. A program can read one of these numbers, in what it hears
 * of a move, and the other one is what a full disk was full at.
 */
function countAlike({ store }: World): void {
  store[Head.MOVED] = store[Head.CHANGES] = COUNTED
}
/** A system at one moment: its tables, and what is in the blocks that are taken. */
export interface Kept {
  readonly tables: Tables
  readonly blocks: readonly { readonly live: Uint8Array; readonly was: Uint8Array }[]
}
/** Everything by which systems are compared, `compare` two of them and `written` one with its written answer. */
export interface Seen {
  /** They are `comparable`. */
  readonly tables: Tables
  /** Of the program, whole pages. */
  readonly memory: Int32Array
  /** What is in the pipes, and in the blocks of programs that begin. */
  readonly blocks: Int32Array
  /** The rows of the threads that may go on since the preparations. */
  readonly woken: readonly number[]
  /** Whether there is something new for the disk since then. */
  readonly hasChanged: boolean
}
/** The same for what a stop has left, once somebody else has looked after it. No undo puts back what was in the blocks. */
export interface Left {
  readonly tables: Tables
  /** How much is typed or printed and not yet taken, and the bytes. */
  readonly onTerminals: Int32Array
}
/** After a stop nobody knows where the next name of an open directory is. */
export function leftIn(tables: Tables, onTerminals: Int32Array): Left {
  clearListHints(tables)
  return { tables, onTerminals }
}
const wordsIn = ({ buffer, byteOffset, byteLength }: Uint8Array): Int32Array =>
  new Int32Array(buffer, byteOffset, byteLength / WORD_BYTES)
/** What a call begins with beside the tables. */
interface Begun {
  /** Of its program, whole pages. */
  readonly memory: Uint8Array
  readonly blocks: Int32Array
  /** What a Worker knows about each thread. */
  readonly tasks: readonly (readonly [task: Task, was: Partial<Task>])[]
}
/** A system in which a case has made its preparations. */
export class Side {
  readonly program: Program
  readonly live: Tables
  /** A Worker that goes on when the other one has ended. */
  private readonly judge: World
  private readonly slept: readonly number[]
  private readonly changes: number
  private readonly begun: Begun
  constructor(
    readonly version: Version,
    private readonly tried: Case,
    readonly isDurable: boolean,
    isShared = false,
  ) {
    clock.now = THEN
    Object.assign(answering, version.core)
    const world = makeWorld(isDurable, PAGES, PROCESSES, ROWS)
    countAlike(world)
    this.program = new Program(world, isShared)
    if (tried.isLost) this.leaveAlone()
    prepareWith(this.program, tried)
    inOneMoment(world)
    this.live = tablesOf(world)
    this.judge = this.newWorker(OTHER)
    this.slept = this.wakeWords()
    this.changes = this.live.store[Head.CHANGES]!
    const { bytes, task, children } = this.program
    const tasks = new Set(world.tasks.concat(children, task))
    this.begun = {
      memory: bytes.slice(),
      blocks: this.allBlocks().slice(),
      tasks: Array.from(tasks, (one) => [one, { ...one }] as const),
    }
    clock.now = NOW
  }
  /** Everybody but the caller lives in the Worker that is not lost. */
  private leaveAlone(): void {
    const { kernel, tasks } = this.program.world
    this.program.world.programs.beFirst(0)
    for (const { slot } of tasks) setProcessWord(kernel, slot, P.Worker, OTHER)
    const child = this.program.fork(WORKER)
    if (typeof child === "number") throw new Error(`no child: ${child}`)
    this.program.children.length = 0
    this.program.as(child)
  }
  private newWorker(worker: number, step?: () => void): World {
    const { at, kernel, tasks } = this.program.world
    Object.assign(answering, this.version.core)
    return newWorker(kernel.memory, at, worker, tasks, step)
  }
  /**
   * Makes the call in a new Worker, which runs `step` at each of its steps. Whoever does that again has put back the tables. All else
   * is here as at first too, or a call could go another way because of what the last one left.
   */
  callStepped(step: () => void): unknown {
    const { bytes } = this.program
    const { memory, blocks, tasks } = this.begun
    bytes.set(memory)
    bytes.fill(0, memory.length)
    this.allBlocks().set(blocks)
    for (const [task, was] of tasks) Object.assign(task, was)
    return this.tried.call(this.program.in(this.newWorker(WORKER, step)))
  }
  call(): unknown {
    return this.tried.call(this.program)
  }
  /**
   * The same, and looks whether this version answered it itself. Otherwise another one has, or nobody, and nobody would know. A call
   * that has to wait has not been answered, so nothing is said about it.
   */
  async callItself(): Promise<{ answer: unknown; bad: string[] }> {
    const { name, answered } = this.version
    const before = answered?.()
    const answer = await this.call()
    if (!answered || answer === Ended.WAITS) return { answer, bad: [] }
    const isOwn = answered() !== before
    if (isOwn === !this.tried.notInRust) return { answer, bad: [] }
    const what = isOwn ? "answers this now, so take `notInRust` away" : "was not asked"
    return { answer, bad: [`${name} ${what}`] }
  }
  /** What another Worker makes of a Worker that has ended there. */
  async mend(): Promise<void> {
    const { kernel } = this.judge
    if (this.tried.isLost) await kernel.recover(WORKER)
    else this.takeOver()
    if (this.tried.isInPieces) endInterruptedCut(kernel, this.program.task.slot)
    if (this.tried.buries !== undefined) await kernel.recover(this.tried.buries)
    this.closeOrphans()
    this.version.afterMend?.(this.judge)
  }
  /** Whoever gives the lock back looks after the terminals with a note, also when the Worker ended before it could do that. */
  private takeOver(): void {
    const { kernel } = this.judge
    if (!kernel.core) return this.takeOverInTypeScript()
    // Rust leaves a note about every terminal when that Worker had the lock.
    this.version.core.takeOver(this.judge, WORKER)
    // Otherwise the next line would wait for a Worker that has ended.
    if (kernel.mutex.holder === WORKER + 1)
      throw new Error("nobody took the lock from the lost Worker")
    kernel.mutex.take()
    kernel.mutex.drop()
  }
  private takeOverInTypeScript(): void {
    const files = comparisonFiles(this.judge.files)
    const { lock } = files
    if (lock.takeOver(WORKER + 1)) {
      files.mend()
      // As `recover` does it: every terminal is looked after, because the note about one may be lost with that Worker.
      comparisonKernel(this.judge.kernel).onRecovered?.()
    } else lock.take()
    lock.drop()
  }
  /**
   * The files that the lost Worker had open for itself. In Rust only a Worker with its number can close one, and otherwise a burial,
   * which would also end its programs.
   */
  private closeOrphans(): void {
    if (!this.judge.kernel.core) return closeOrphans(this.judge, WORKER)
    const orphans = orphansOf(this.judge.files, WORKER)
    if (orphans.length === 0) return
    const { calls } = this.newWorker(WORKER)
    for (const handle of orphans) closePreparedProgram(calls, this.program.task.slot, handle)
  }
  /** The check takes the lock, and whoever gives it back looks after the terminals with a note. That is for the calls to do. */
  broken(): readonly string[] {
    const { words } = this.program.world
    const notes = words[G.Notes]!
    words[G.Notes] = 0
    // A start has the file of its program open for its Worker, and so may one that is lost.
    const { files } = this.judge
    const own = [WORKER, this.tried.buries ?? WORKER].flatMap((worker) => orphansOf(files, worker))
    const wrong = broken(this.judge, own).concat(this.brokenBeside())
    words[G.Notes] = notes
    const isAllInRust = this.version.answered && !this.tried.notInRust
    return isAllInRust ? wrong.concat(wrongNames(this.live)) : wrong
  }
  /** The same after a stop. Nobody buries the Worker here, and until then it may leave a process whose end it has begun. */
  brokenByStop(): readonly string[] {
    return this.broken().filter((text) => !text.endsWith(NOBODY_GOES_ON))
  }
  /** The rules for the tables of the modules beside the kernel. */
  private brokenBeside(): readonly string[] {
    return auditFeatures(this.judge.kernel).concat(wrongStays(this.live))
  }
  private wakeWords(): readonly number[] {
    const { kernel, at } = this.program.world
    return Array.from({ length: at.processes }, (_, slot) => kernel.proc(slot, P.Wake))
  }
  /** What is there now. Nothing else of a system is compared. */
  seen(): Seen {
    return {
      tables: comparable(this.live),
      memory: new Int32Array(this.program.memory.buffer.slice(0)),
      blocks: this.blocks(),
      woken: this.woken(),
      hasChanged: this.hasChanged(),
    }
  }
  /** What there is after a stop and `mend`. The tables go to `room`, if there is some. */
  left(room?: Tables): Left {
    const tables = comparable(this.live, room)
    if (!this.tried.isLost) clearUntilBurial(tables.kernel, WORKER)
    return leftIn(tables, this.onTerminals())
  }
  private woken(): readonly number[] {
    return this.wakeWords().flatMap((word, slot) => (word === this.slept[slot] ? [] : [slot]))
  }
  /** Everything as it is now. It takes the place of `into`, if there is one, because to make tables takes longer than to fill them. */
  keep(into?: Kept): Kept {
    const { at, words, kernel } = this.program.world
    const tables = into?.tables ?? copyOf(this.live)
    if (into) copyInto(tables, this.live)
    const blocks = Array.from({ length: at.blocks }, (_, block) => block)
      .filter((block) => words[BLOCK_BASE + block] !== 0)
      .map((block) => kernel.data(block, BLOCK_BYTES))
      .map((live) => ({ live, was: live.slice() }))
    return { tables, blocks }
  }
  /** Whether nothing has changed since then. */
  isAs({ tables, blocks }: Kept): boolean {
    return (
      areAlike(this.live, tables) &&
      blocks.every(({ live, was }) => isAlike(wordsIn(live), wordsIn(was)))
    )
  }
  putBack({ tables, blocks }: Kept): void {
    restore(this.live, tables)
    for (const { live, was } of blocks) live.set(was)
  }
  /** The tables only say where it is, and no undo brings back what was there before. */
  onTerminals(): Int32Array {
    const { words, kernel } = this.program.world
    const rows = Array.from({ length: MAX_TERMINALS }, (_, i) => TERMINAL_BASE + i * T.WORDS)
    const parts = rows
      .filter((row) => words[row + T.State] !== 0)
      .flatMap((row) => {
        const block = kernel.data(words[row + TerminalRow.Block]!, BLOCK_BYTES)
        return RINGS_AT.map(({ from, bytes, tail, head, unit }) => {
          const first = words[row + T.Rules + tail]! * unit
          const length = Math.max(0, words[row + T.Rules + head]! * unit - first)
          return Uint8Array.from({ length }, (_, i) => block[from + ((first + i) % bytes)]!)
        })
      })
    const bytes = parts.flatMap((part) => Array.from(part))
    return Int32Array.from([bytes.length].concat(bytes))
  }
  private hasChanged(): boolean {
    return this.live.store[Head.CHANGES] !== this.changes
  }
  /** With the small rings in front of them. */
  private allBlocks(): Int32Array {
    const { at, words } = this.program.world
    return words.subarray(at.ringBytes / WORD_BYTES, at.base)
  }
  /** Nobody reads what is left in a free block. */
  private blocks(): Int32Array {
    const { at, words, kernel } = this.program.world
    const from = at.ringBytes / WORD_BYTES
    const blocks = this.allBlocks().slice()
    for (let block = 0; block < at.blocks; block++) {
      if (words[BLOCK_BASE + block]) continue
      const { byteOffset } = kernel.data(block, BLOCK_BYTES)
      blocks.fill(0, byteOffset / WORD_BYTES - from, (byteOffset + BLOCK_BYTES) / WORD_BYTES - from)
    }
    return blocks
  }
}
/** To whom a word of `Seen.blocks` belongs. Each pipe has a small ring in front of the blocks. */
export function placeInBlocks(
  { ringBytes, blockBytes }: Tables["at"],
  word: number,
): { readonly table: string; readonly row: number; readonly place: number } {
  const [rings, ring, block] = [blockBytes - ringBytes, SMALL_PIPE_BYTES, BLOCK_BYTES].map(
    (bytes) => bytes / WORD_BYTES,
  ) as [number, number, number]
  if (word < rings) return { table: "ring", row: Math.floor(word / ring), place: word % ring }
  const inBlocks = word - rings
  return { table: "block", row: Math.floor(inBlocks / block), place: inBlocks % block }
}
