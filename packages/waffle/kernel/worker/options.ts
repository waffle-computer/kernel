/** What the page tells a Worker about running programs, and what the Worker counts while it does. */
import type { CoreModules } from "../core.ts"
import type { WorkerCalls } from "./task/binding.ts"
import type { Question } from "./task/questions.ts"
import type { KnownMemory } from "./shared-images.ts"
import type { Admit } from "./admission/admitted.ts"
import type { MemoryLimits } from "./instances/memory-budget.ts"
import type { Compiled, CompiledFile, Image } from "./program.ts"
import type { ProgramsElsewhere } from "./program-file.ts"
import type { Host } from "./host.ts"
import type { MappedThreads } from "../shared-memory/lifetime/contract.ts"
import type { SlotLimits } from "./instances/slots.ts"

/** When a program goes to another Worker instead of the one its parent is in. */
export enum Spread {
  /** Never. */
  NONE = "none",
  /** When something else here has used up its turn and wants to go on. If no Worker is free, it waits for one that the page adds. */
  CROWDED = "crowded",
  /** Also when it is part of a background job and a Worker is free. */
  BUSY = "busy",
  /** And for every stage of a pipeline. */
  STAGES = "stages",
}
/** A program that forks, as whoever gets its copies has to know it. */
export interface Forking {
  /** Its number, see `CopiesFile`. */
  readonly id: number
  readonly module: WebAssembly.Module
  /** A copy of its file, which only the way without the build's files needs. The page has it when the system image doesn't. */
  readonly bytes: () => Uint8Array<ArrayBuffer> | undefined
  /** What the page has brought instead. Without memory the copies are made again, and a package should not bring this each time. */
  brought?: Uint8Array
}
export interface Copies {
  readonly module: WebAssembly.Module
  /** It has all copies, though the build has made more than one file. */
  readonly hasAll: boolean
}
export interface HostOptions {
  readonly sliceMs?: number
  /** The same for a program that has used up one already, while one that has not could go on. */
  readonly sharedSliceMs?: number
  /** The same while its parent waits to get the shared instance back. */
  readonly lentSliceMs?: number
  /** The same once another Worker has woken a program that waits here. */
  readonly wakeSliceMs?: number
  /** Look at the clock after this many system calls, or this much data. */
  readonly meteredCalls?: number
  readonly spread?: Spread
  /** Which instances of ended programs a Worker keeps. */
  readonly kept?: SlotLimits
  readonly memory?: MemoryLimits
  /** After so long without a refusal, an engine that gives a memory has some again. */
  readonly calmMs?: number
  /** Compare every kept instance with one that never ran. For tests. */
  readonly checked?: boolean
  /** Tell the page what a process waits for. */
  readonly want?: (question: Question) => void
  readonly trace?: (line: string) => void
  readonly diagnostic?: (text: string) => void
  /** Tell the page's owner of something that only they can put right. */
  readonly complain?: (problem: string) => void
  /** Print every call that comes over a lane. */
  readonly traceLanes?: boolean
  /** Tell the other Workers about a program that this one compiled. `bytes` are for the page: see `page/fork/program-bytes.ts`. */
  readonly share?: (compiled: Compiled, bytes?: Uint8Array) => void
  /** The same for a program in a file, which has no number: one that was compiled before anybody started it, or that has threads. */
  readonly shareFile?: (file: CompiledFile) => void
  /** Tell them about a shared memory that this one made. */
  readonly shareMemory?: (known: KnownMemory) => void
  /** Ask for a call after a turn of the event loop. Bun handles many port messages in one turn, so it needs another way. */
  readonly askTurn?: (turn: () => void) => void
  /**
   * Make a program ready to run. `checked` adds what the comparison of kept instances needs. The signal comes when nobody
   * waits for it any more. A `CompileError` says that the program is wrong, and any other error that it could not be done now.
   */
  readonly compile: (
    id: number,
    source: Uint8Array<ArrayBuffer>,
    checked: boolean | undefined,
    signal: AbortSignal,
  ) => Promise<Compiled>
  /** Finds programs whose files are not in the store. Without it there are none. */
  readonly elsewhere?: (calls: WorkerCalls) => ProgramsElsewhere
  /** Makes programs from files ready in a Worker that cannot wait for it. */
  readonly admit?: Admit
  /** Get the module that its forked processes go on in. Asked for when it first forks, and again for the second `file`. */
  readonly companion: (program: Forking, file: number, signal: AbortSignal) => Promise<Copies>
  /** What programs with shared mappings need. Without it none can have any. */
  readonly mappings?: (host: Host) => MappedThreads<Image>
  /** False: don't look at the stack before a fork, so that a missing copy is found after it. For tests. */
  readonly foresees?: boolean
}
/** What the page tells a Worker of them. That makes its core of the modules. */
export interface SentOptions extends Partial<HostOptions> {
  readonly core: CoreModules
}
export interface Counters {
  forks: number
  splits: number
  execs: number
  suspends: number
  turns: number
  /** Programs started in, and shells moved to, another Worker. */
  sent: number
  moved: number
  /** Programs that went back to where they were sent from, because there was no memory for them here. */
  returned: number
  taken: number
  /** From when those were sent until they began here: all together, and the longest, in milliseconds. */
  takenMs: number
  takenMostMs: number
  /** How often the engine had no room for a memory. */
  starved: number
  /** Threads that began here. */
  threads: number
  /** Forks that needed the second file of copies, though the look at the stack before them had not shown it. */
  unforeseen: number
}
