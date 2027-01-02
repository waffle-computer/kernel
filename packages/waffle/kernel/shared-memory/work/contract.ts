/** What the mapping work of a call needs from the thread, its Worker and the storage behind it. */
import type { RustCore } from "../../core/core.ts"
import type { Scheduler } from "../../core/host/scheduler.ts"
import type { WorkerBuffers } from "../delivery/worker.ts"
import type { HeldPart } from "../exchange/exchange.ts"
import type { MappingRange } from "../exchange/thread.ts"

/** Whoever yields one holds neither Busy nor the kernel's lock, and looks at everything again
 * afterwards: any of them can end early. */
export type Wait =
  /** Until the Busy word of this part is no longer `holder`. */
  | { readonly part: number; readonly holder: number }
  /** Until this Worker has the buffer of the part. When the page refuses it, the operation ends here
   * and its call answers why. The page may never answer, so this ends early as well. */
  | { readonly part: number }
  /** Until the wake word of the thread is no longer `seen`, as the kernel answers it. */
  | { readonly seen: number }
  | { readonly settles: Promise<unknown> }
  /** Others may run here, if it is their turn. */
  | { readonly turn: true }

/** An operation that goes on after each wait. One that is left at a wait leaves nothing behind. */
export type Steps<T> = Generator<Wait, T, void>

export interface WaitingKernel extends Pick<Scheduler, "words" | "parkedAt" | "proc"> {
  wakeProcess(slot: number): void
}

export interface WaitHost {
  readonly core: RustCore
  readonly kernel: WaitingKernel
  readonly buffers: Pick<WorkerBuffers, "get" | "request">
}

/** The exchange of one thread with one program, once that has asked for a shared mapping. */
export interface MappedThread {
  /** Takes everything that the thread has stored to the files, and brings what is new there. It
   * never returns early with parts left, because that would count as a whole exchange. */
  before(): Steps<void>
  /** Fills a copy and its twin. The part is held, and nobody exchanges the copy yet. */
  fill(map: MappingRange, file: HeldPart): void
}

export interface MappedStorage {
  /** Brings the bytes of a part to its file, and to the disk where it has one. 0 or an errno. */
  save(caller: number, part: number): Steps<number>
  /** Does what it can at once for the parts that nobody maps, and hands on the rest. The process
   * that has asked can be over by then. */
  sweep(): void
}

export interface WorkHost extends WaitHost {
  /** Loads the exchange on first use. An errno when there is none to be had, but never EAGAIN: the
   * bridge would take that for an exchange that has slept. */
  thread(): Steps<MappedThread | number>
  readonly storage: MappedStorage
  /** Throws now if the stack has no room for what follows. With Busy it would be too late. */
  tryStack(): void
}
