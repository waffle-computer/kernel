import { nsAt } from "../../store/time.ts"
import {
  BLOCK_BYTES,
  F,
  FD_FILE,
  FILE_BASE,
  G,
  LEAVING,
  M,
  MAX_FDS,
  MAX_WORKERS,
  MEMORY_BASE,
  MemoryState,
  NONE,
  P,
  PROC_BASE,
  ProcState,
  QUEUE_BASE,
  Signal,
  T,
  TERMINAL_BASE,
  W,
  WORKER_BASE,
} from "./layout.ts"
import type { KernelLayout } from "./memory.ts"
import type { MemoryRow } from "./process.ts"
/** Views of the shared tables. Reading never takes the lock. */
export class Tables {
  constructor(
    readonly memory: SharedArrayBuffer,
    /** Of the store, which has the lock and the undo log. */
    readonly at: KernelLayout,
  ) {
    this.words = new Int32Array(memory)
    this.bytes = new Uint8Array(memory)
  }

  readonly words: Int32Array

  readonly bytes: Uint8Array

  /** What the programs of all Workers have together, in pages. An ended Worker's count until `recover`. */
  memoryHeld(): number {
    return this.heldIn(W.Pages)
  }

  /** How many memories the programs of all Workers have. Those that threads share are not among them. */
  memoriesHeld(): number {
    return this.heldIn(W.Memories)
  }

  /** How many Workers the page has ended that still have the memory of a program. */
  leavingWorkers(): number {
    return Atomics.load(this.words, G.Leaving)
  }

  private heldIn(word: W.Pages | W.Memories): number {
    let all = 0
    for (let worker = 0; worker < MAX_WORKERS; worker++)
      all += Atomics.load(this.words, WORKER_BASE + worker * W.WORDS + word)
    return all
  }

  /** The number of a process of `worker` that has to end and is still there, or `NONE`. A stopped one only ends once it goes on. Only a hint. */
  dyingIn(worker: number): number {
    const { words } = this
    for (let slot = 0, end = this.procHigh; slot < end; slot++) {
      const row = PROC_BASE + slot * P.WORDS
      if (
        words[row + P.State] === ProcState.Running &&
        words[row + P.Worker] === worker &&
        this.isEnding(slot)
      )
        return words[row + P.Pid]!
    }
    return NONE
  }

  // Blocks of shared data: pipe buffers, arguments and fork memory

  /** Where a block begins, in bytes. */
  blockAt(block: number): number {
    return this.at.blockBytes + block * BLOCK_BYTES
  }

  data(block: number, bytes: number): Uint8Array {
    return new Uint8Array(this.memory, this.blockAt(block), bytes)
  }

  /** From this row on, no process has one. Whoever looks at all of them stops here. */
  get procHigh(): number {
    return this.words[G.ProcHigh]!
  }

  /** Its process is stopped. Only going on changes that, or its end. */
  isStopped(slot: number): boolean {
    const kill = this.proc(slot, P.Kill)
    return (
      kill !== Signal.KILL &&
      kill !== LEAVING &&
      this.proc(this.proc(slot, P.Home), P.Stopped) !== 0
    )
  }

  /** It has to leave its program. When it is stopped, only once it goes on. */
  isEnding(slot: number): boolean {
    return this.proc(slot, P.Kill) !== 0 && !this.isStopped(slot)
  }

  // Threads

  /** The row of the process that a thread belongs to. */
  homeOf(slot: number): number {
    return this.proc(slot, P.Home)
  }

  /** The thread after `slot` in its process, or NONE. The first is the row of the process itself. */
  nextThread(slot: number): number {
    return this.words[PROC_BASE + slot * P.WORDS + P.NextThread]! - 1
  }

  /** Whether the process of `slot` has more than one thread. */
  hasThreads(slot: number): boolean {
    return this.proc(this.proc(slot, P.Home), P.Threads) !== 0
  }

  /** The row of a thread by its number inside the process of `slot`, or NONE. */
  threadOf(slot: number, thread: number): number {
    let at = this.proc(slot, P.Home)
    while (at !== NONE && this.proc(at, P.Thread) !== thread) at = this.nextThread(at)
    return at
  }

  /** The `version` that this thread was started with. */
  versionFor(slot: number): bigint {
    return nsAt(this.words, PROC_BASE + slot * P.WORDS + P.Version)
  }

  /** How the process of `slot` ends, for a thread that was told to leave. */
  exitOf(slot: number): number {
    return this.proc(this.proc(slot, P.Home), P.Exit) - 1
  }

  /** How many pages all shared memories have, with what is kept for some. */
  sharedHeld(): number {
    let all = 0
    for (let at = MEMORY_BASE + M.Counts; at < QUEUE_BASE; at += M.WORDS)
      all += Atomics.load(this.words, at)
    return all
  }

  /** The same without what is kept. Nobody can give that up. */
  sharedMade(): number {
    let all = 0
    for (let at = MEMORY_BASE + M.Size; at < QUEUE_BASE; at += M.WORDS)
      all += Atomics.load(this.words, at)
    return all
  }

  /** How many pages the page lets shared memories become beside those that are there, of which each may get so many to `spare`. */
  memoryLeft(spare: number): number {
    const limit = Atomics.load(this.words, G.MemoryLimit) - 1
    if (limit === NONE) return Infinity
    let left = limit
    for (let row = MEMORY_BASE; row < QUEUE_BASE; row += M.WORDS)
      if (Atomics.load(this.words, row + M.State) !== MemoryState.None)
        left -= Atomics.load(this.words, row + M.Maximum) + spare
    return left
  }

  /** What the table says of a memory. Another Worker may change it meanwhile. */
  memoryAt(memory: number): MemoryRow {
    const word = (at: M): number => Atomics.load(this.words, MEMORY_BASE + memory * M.WORDS + at)
    return {
      state: word(M.State),
      most: word(M.Maximum),
      size: word(M.Size),
      counts: word(M.Counts),
    }
  }

  memoryOf(slot: number): number {
    return this.proc(this.proc(slot, P.Home), P.Memory) - 1
  }

  /** Where the size of the program in a memory is written. */
  memorySizeAt(memory: number): { readonly words: Int32Array; readonly at: number } {
    return { words: this.words, at: MEMORY_BASE + memory * M.WORDS + M.Pages }
  }

  memoryPages(memory: number): number {
    return Atomics.load(this.words, MEMORY_BASE + memory * M.WORDS + M.Pages)
  }

  /** The row of a process, or NONE. */
  find(pid: number): number {
    for (let slot = 0, end = this.procHigh; slot < end; slot++)
      if (
        this.proc(slot, P.State) !== ProcState.Free &&
        this.proc(slot, P.Pid) === pid &&
        this.proc(slot, P.Home) === slot
      )
        return slot
    return NONE
  }

  proc(slot: number, field: P): number {
    return Atomics.load(this.words, PROC_BASE + slot * P.WORDS + field)
  }

  /** All descriptors of a process are below this one. */
  fdHigh(slot: number): number {
    return this.words[PROC_BASE + slot * P.WORDS + P.FdHigh]!
  }

  /** The description behind a descriptor, or -1. */
  file(slot: number, fd: number): number {
    if (fd < 0 || fd >= MAX_FDS) return NONE
    return (this.words[PROC_BASE + slot * P.WORDS + P.Fds + fd]! & FD_FILE) - 1
  }

  fdWord(slot: number, fd: number): number {
    if (fd < 0 || fd >= MAX_FDS) return 0
    return this.words[PROC_BASE + slot * P.WORDS + P.Fds + fd]!
  }

  fileWord(file: number, field: F): number {
    return this.words[FILE_BASE + file * F.WORDS + field]!
  }

  terminalWord(terminal: number, field: T): number {
    return Atomics.load(this.words, TERMINAL_BASE + terminal * T.WORDS + field)
  }
}
