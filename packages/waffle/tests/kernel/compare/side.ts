/** A system with one version of the kernel's core, in which a case is tried. */
import {
  BLOCK_BASE,
  BLOCK_BYTES,
  Flow,
  Futex,
  G,
  LineWord,
  MAX_TERMINALS,
  P,
  PROC_BASE,
  QUEUE_BASE,
  T,
  TERMINAL_BASE,
  TerminalRow,
  W,
  WORD_BYTES,
  WORKER_BASE,
} from "../core.ts"
import {
  type Answering,
  answering,
  broken,
  clock,
  copyOf,
  makeWorld,
  newWorker,
  OTHER,
  type Tables,
  tablesOf,
  WORKER,
  type World,
} from "../world.ts"
import type { Case } from "./case.ts"
import { Program } from "./program.ts"

export interface Version {
  readonly name: string
  readonly core: Answering
  /** How many calls it has answered itself so far. Not there for a version that never leaves one to the other. */
  readonly answered?: () => number
}
/** When the tables are made, and when the call comes. Far enough apart for both words of a time to differ. */
const THEN = 1_700_000_000_000
const NOW = THEN + 1_000_000_001
/** No more than the cases need, because all tables are compared after each step. */
const PAGES = 64
const PROCESSES = 48
/** Counters that say how much work it was, and nothing about the system. */
const COUNTERS = [G.OverWake, G.Demand, G.LocksRecovered, G.UpdatesUndone, G.WordsUndone]

/** How often a thread was woken, and what its call on a terminal keeps for the next step. TypeScript keeps that in the Worker. */
const OF_A_THREAD = [P.Wake, P.TtyUntil, P.TtyUntil + 1, P.TtyCall]

/**
 * The tables without what the versions need not have in common: how often somebody was woken, the time of day, where a thread has
 * waited for a word that doesn't any more, and what is left of a step that is over.
 */
export function comparable(live: Tables): Tables {
  const tables = copyOf(live)
  const { kernel: words, at } = tables
  for (let slot = 0; slot < at.processes; slot++) {
    const row = PROC_BASE + slot * P.WORDS
    for (const word of OF_A_THREAD) words[row + word] = 0
    if (words[row + P.Futex] !== Futex.Waiting)
      words[row + P.FutexAt] = words[row + P.FutexTurn] = 0
  }
  for (const worker of [WORKER, OTHER]) {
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
  return tables
}

/** A system in which a case has made its preparations. */
export class Side {
  readonly program: Program
  readonly live: Tables
  /** A Worker that goes on when the other one has ended. */
  private readonly judge: World
  private readonly slept: readonly number[]
  constructor(
    readonly version: Version,
    private readonly tried: Case,
    isDurable: boolean,
    isShared = false,
  ) {
    clock.now = THEN
    Object.assign(answering, version.core)
    const world = makeWorld(isDurable, PAGES, PROCESSES)
    this.program = new Program(world, isShared)
    if (tried.isLost) this.leaveAlone()
    tried.prepare?.(this.program)
    this.live = tablesOf(world)
    this.judge = this.newWorker(OTHER)
    this.slept = this.wakeWords()
    clock.now = NOW
  }
  /** Everybody but the caller lives in the Worker that is not lost. */
  private leaveAlone(): void {
    const { kernel, tasks } = this.program.world
    kernel.beFirst(0)
    for (const { slot } of tasks) kernel.setProc(slot, P.Worker, OTHER)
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
  /** Makes the call in a new Worker, which runs `step` at each of its steps. */
  callStepped(step: () => void): unknown {
    return this.tried.call(this.program.in(this.newWorker(WORKER, step)))
  }
  call(): unknown {
    return this.tried.call(this.program)
  }
  /** What another Worker makes of a Worker that has ended there. */
  async mend(): Promise<void> {
    const { files, kernel } = this.judge
    if (this.tried.isLost) return void (await kernel.recover(WORKER))
    const { lock } = files
    if (!lock.takeOver(WORKER + 1)) return
    files.mend()
    // As `recover` does it: every terminal is looked after, because the note about one may be lost with that Worker.
    kernel.onRecovered?.()
    lock.drop()
  }
  broken(): readonly string[] {
    return broken(this.judge)
  }
  private wakeWords(): readonly number[] {
    const { kernel, at } = this.program.world
    return Array.from({ length: at.processes }, (_, slot) => kernel.proc(slot, P.Wake))
  }
  /** Who may go on since the preparations. */
  woken(): string {
    const moved = this.wakeWords().flatMap((word, slot) =>
      word === this.slept[slot] ? [] : [slot],
    )
    return moved.join() || "nobody"
  }
  /** What is in the pipes, and in the blocks of programs that begin. Nobody reads what is left in a free block. */
  blocks(): Int32Array {
    const { at, words, kernel } = this.program.world
    const from = at.ringBytes / WORD_BYTES
    const blocks = words.slice(from, at.base)
    for (let block = 0; block < at.blocks; block++) {
      if (words[BLOCK_BASE + block]) continue
      const { byteOffset } = kernel.data(block, BLOCK_BYTES)
      blocks.fill(0, byteOffset / WORD_BYTES - from, (byteOffset + BLOCK_BYTES) / WORD_BYTES - from)
    }
    return blocks
  }
}
