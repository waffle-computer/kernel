import type { SharedGuestAlias } from "../../../memory/shared-guest.js"
import type { Ticket } from "../../../memory/reservations.js"
import type { WorkerSource } from "../../worker/source.js"
import type { ThreadImageRecord } from "../image-records.js"
import type { StopDrain, WorkerImage } from "../worker-image.js"

// A thread's end and its Worker's end are two events. `THREAD_ENDED` proves the first: nothing of
// the thread runs any more, so its ids, lanes and place in the process are free. The Worker's
// physical exit proves the second: its memory is unmapped, so its bytes return.

/** What a secondary thread's Worker is doing. */
export const ThreadWorkerState = Object.freeze({
  /** A thread has it. */
  RUNNING: "running",
  /** Its thread returned, and the page waits for `THREAD_ENDED`. */
  ENDING: "ending",
  /** No thread has it: its process may run the next one on it. */
  IDLE: "idle",
  /** Its stop began: it is terminated and then waited for. */
  STOPPING: "stopping",
} as const)
export type ThreadWorkerState = (typeof ThreadWorkerState)[keyof typeof ThreadWorkerState]

/** Settles bytes an ended thread left mapped: `true` once its Worker's exit is proven. */
export type WorkerCharge = (proven: boolean) => void

/**
 * One secondary Worker of a threaded process, from its launch until it is gone. Everything that
 * stops or fences the process goes through these records, whether or not a thread has the Worker.
 */
export interface ThreadWorkerRecord {
  /** The launch the Worker runs or last ran; each thread brings its own. */
  image: WorkerImage
  readonly ticket: Ticket
  /** The Worker's alias of the process memory. */
  readonly alias: SharedGuestAlias
  readonly source: WorkerSource
  /** Waffle's bootstrap runs its threads, so `THREAD_ENDED` is worth waiting for. */
  readonly provesEnd: boolean
  /** The thread that has the Worker, until that thread ended. */
  thread?: ThreadImageRecord
  state: ThreadWorkerState
  /** Counts the Worker's launches. Its messages about a thread's end name the one they mean. */
  launch: number
  /** The attachment ports of its ended threads that still miss messages the threads posted. */
  late: readonly StopDrain[]
  /** What its ended threads left mapped. */
  readonly charges: WorkerCharge[]
  /** The bytes of every buffer its threads were given, which its realm may hold until it exits. */
  mappedBytes: number
  /** `mappedBytes` before the thread that has it, or had it last. */
  earlierBytes: number
  /** It failed outside any thread, so no other thread may run on it. */
  failed: boolean
  /** Settles `true` on `THREAD_ENDED`, and `false` when the page stops waiting for it. */
  ended: ReturnType<typeof Promise.withResolvers<boolean>>
  /** The end of the thread that has it, once `THREAD_ENDED` proved it. */
  ending?: Promise<void>
  /** Its one stop, which also ends the thread that has it. */
  stopping?: Promise<void>
  /** Settles once the Worker stopped, proven or not. */
  readonly exited: ReturnType<typeof Promise.withResolvers<void>>
}
