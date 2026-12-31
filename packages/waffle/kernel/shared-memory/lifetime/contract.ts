/** What decides about the turns and the copies of a program needs from what exchanges them. */
import type { Task } from "../../worker/task/task.ts"
import type { MappedPrograms } from "../entry/contract.ts"
import type { MappingRange } from "../exchange/thread.ts"

/** What counts here of a running instance of the Worker, which says what else it has. */
export interface MappedImage {
  readonly program: unknown
  readonly exports: object
  /** The number of its shared memory, or `NONE`. */
  readonly number: number
  readonly place: {
    readonly seat: { readonly proc: Task }
    readonly guest: { readonly all: Uint8Array }
  }
}
/** A process that has lent its memory, with the ranges of it that were saved, back to back. */
export interface SavedMemory {
  readonly proc: Task
  readonly bytes: Uint8Array
  readonly ranges: readonly { readonly from: number; readonly end: number }[]
}

/** The thread that runs in an image, from its first store there to its last one. */
export interface MappedThread {
  /** Whether it can store now. Not while it sleeps in a call. */
  readonly isIn: boolean
  /** Tells the kernel where the notes are, and goes in. */
  start(): Promise<void>
  /** Brings all that it has stored to the files. */
  before(): Promise<void>
  /** Takes back that it can store, whether it `isIn` or not, and only once: a second call throws and changes nothing. */
  leave(): void
  /** Copies a whole part into a mapping. The caller has its Busy, and has it no more when this throws: the memory is torn then. */
  fill(part: number, map: MappingRange, buffer: SharedArrayBuffer): void
}

export interface MappedThreads<Image extends MappedImage = MappedImage> {
  /** For each new instance. Without it no program can use a file that somebody has mapped. */
  readonly programs?: MappedPrograms
  /** Whether a program was prepared for shared mappings. */
  selects(program: Image["program"]): boolean
  make(image: Image, proc: Task): MappedThread | Promise<MappedThread>
  /** Comes back when it is worth to look at the part again, however that wait has ended. */
  busyOver(part: number, holder: number): Promise<void>
  /** Some files may have no mapping any more. */
  sweep(): void
}
