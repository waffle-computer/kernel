/** What the entry of a program with shared mappings needs from its Worker, and what it offers to it. */
import type { Guest } from "../../abi/guest.ts"
import type { GuestImport } from "../../abi/imports.ts"
import type { Placement, Seat } from "../../abi/placement.ts"
import type { WorkerInRust } from "../../core/host/worker-in-rust.ts"
import type { Task } from "../../worker/task/task.ts"
import type { WorkerBuffers } from "../delivery/worker.ts"
import type { HeldPart, loadExchange } from "../exchange/exchange.ts"
import type { MappingRange } from "../exchange/thread.ts"
import type { ProgramEntry } from "./program-entry.ts"

/** What a program can sleep for in the middle of an exchange. */
export type Pause =
  /** Until the Busy word of this part is no longer `holder`. */
  { readonly part: number; readonly holder: number } | { readonly settles: Promise<unknown> }
/** Whoever yields one holds neither Busy nor the kernel's lock, and looks at everything again afterwards. */
export type Wait =
  | Pause
  /** Until this Worker has the buffer of the part. */
  | { readonly part: number }
export type Steps<T, W = Wait> = Generator<W, T, void>

export type Binder = Awaited<ReturnType<typeof loadExchange>>
export type ExchangeBinding = ReturnType<Binder>

/** The turns of one thread. Each operation runs to its end before the next one begins, or the thread leaves for good. */
export interface ThreadTurns {
  /** Before its first store. */
  start(): Steps<void>
  /** After a sleep, and before the kernel writes to the program. */
  enter(): Steps<void>
  leave(): void
  /** What it has stored goes to the files. */
  before(): Steps<void>
  /** What others have stored comes in. */
  after(): Steps<void>
  /** Both, for an instruction. */
  atomic(opcode: number, address: number, first: bigint, second: bigint): Steps<bigint>
  /** Before the kernel writes there. */
  note(address: number, bytes: number): void
  fill(range: MappingRange, file: HeldPart): void
}
export interface TurnsOf {
  readonly caller: number
  readonly guest: Guest
  /** Where the store notes of the program begin, or 0. */
  readonly notes: number
  readonly run: ExchangeBinding
  /** It has none before the exchange is there, so that whoever needs one waits for both. */
  readonly homes: { get(part: number): SharedArrayBuffer | undefined }
  /** The number of the memory, from 0. */
  readonly memory: number
}

/** One for each Worker. */
export interface EntryHost {
  readonly kernel: Pick<
    WorkerInRust,
    "words" | "parkedAt" | "proc" | "wakeProcess" | "memoryOf" | "hasThreads"
  >
  readonly buffers: Pick<WorkerBuffers, "get" | "request">
  caller(slot: number): number
  /** The part of the file that is mapped at this address, or 0. Throws as an exchange does in a memory where one has broken off. */
  partAt(caller: number, address: number): number
  /** Whether anything is mapped in this memory, by its number from 0. Asked around every call. */
  hasMaps(memory: number): boolean
  /** The same for Wasm: the kernel's tables, and the byte in them where the word of this memory is, 0 while nothing is mapped. */
  readonly maps: { readonly tables: WebAssembly.Memory; at(memory: number): number }
  /** Nobody calls it before a program has mapped a file. */
  load(): Promise<Binder>
  turns(options: TurnsOf): ThreadTurns
  /** The signal that ends a program whose exchange ended with `error`. Undefined when that was something else. */
  signalOf(error: unknown): number | undefined
  /** Before `mmap` and its like change anything. 0 or an errno. */
  beforeMapping(p: Task): number
}

/** What the module beside a program needs for `mmap`. */
export type WorkImports = Readonly<
  Record<"mapping_work" | "mapping_futex", WebAssembly.ImportValue>
>
/** A thread as `mapping_work` sees it. */
export interface WorkingThread {
  /** Yields the wait for a buffer too. Whoever asks for that gets the errno when it never comes, and can leave this there. */
  before(): Steps<void>
  fill(range: MappingRange, file: HeldPart): void
}
/** The file calls that meet a mapping. One for each seat. */
export interface FileParts {
  /** The part that a call has to take first, or 0. */
  need(caller: number): number
  /** 0 when it has it, -1 when it has to wait, or an errno. */
  take(caller: number, part: number): number
  finish(caller: number, part: number, answer: number, write: number): void
  /** 0, an errno, or `BLOCK` when the wake word of the thread will move. */
  wait(caller: number, part: number): number
  /** Before the first look of a call. What an earlier one of this thread has left is over, however that ended. */
  forget(slot: number): void
}

/** What decides whether a program can map files. */
export interface Mapper {
  readonly wanted: readonly GuestImport[]
  readonly memory: WebAssembly.Memory
}
/** What a Worker gives to its programs. Without it a file that somebody has mapped can't be used at all. */
export interface MappedPrograms {
  /** Undefined for a program that can't map files. It has no part in this. */
  enter(
    program: Mapper,
    seat: Seat<Task>,
    guest: Guest,
    placement: Placement<Task>,
  ): ProgramEntry | undefined
  files(): FileParts
  work(seat: Seat<Task>, placement: Placement<Task>, entry: ProgramEntry): WorkImports
}
/** What `waitsOf` needs of that for one program. */
export interface MappedImports {
  readonly files: FileParts | undefined
  /** Only for a program that can map files. */
  readonly work: WorkImports | undefined
}
