/** What file calls on shared parts need from the Worker or the page around them. */
import type { RustCore } from "../../core.ts"
import type { Unfinished } from "../../worker/task/unfinished.ts"
import type { HeldPart } from "../exchange/exchange.ts"

/** The buffers that have been delivered to this Worker. The page has all of them. */
export interface LocalBuffers {
  get(part: number): SharedArrayBuffer | undefined
  /** Outside Busy. 0 when the part can be used here, or a positive errno. */
  request(part: number): Promise<number>
}
/** One for each hold of Busy, with what the kernel has said of the part under it. */
export type Publish = (
  caller: number,
  part: number,
  buffer: SharedArrayBuffer,
  brings: bigint,
) => HeldPart

export type FileCore = Pick<
  RustCore,
  "around" | "caller" | "kernel" | "mapped" | "stage" | "whole" | "worker"
>

/** Nobody else has to do anything first. */
export const DUE = { isDue: true } as const
/** What a call about a part has to wait for, when that isn't the disk. */
export type PartPause =
  /** Until the Busy word of this part is no longer `holder`. */
  | { readonly part: number; readonly holder: number }
  /** Until its buffer is there, or will not come. */
  | { readonly settles: Promise<void> }
  | typeof DUE

/** How one kind of caller waits. All of it is for the call that `by` stands for. */
export interface Patience {
  /** Under Busy, directly after `Answer.NEEDS`: asks the disk. 0, or a negative errno. */
  ask(by: Unfinished, asked: number): number
  /** 0 when there is an answer, `BLOCK`, or a negative errno. */
  brought(by: Unfinished): number
  /** The wait is over or goes no further. What the disk has brought for it may leave memory again. */
  over(by: Unfinished): void
  /** The wake word, before a look that may find nothing. */
  seen(by: Unfinished): number
  /** The caller goes to sleep after this look, and has to look again after so many milliseconds. */
  rest(by: Unfinished, seen: number, ms: number): void
  /** Something has come that it waits for. */
  wake(by: Unfinished): void
  /** Somebody has the kernel lock. Nothing is held here. */
  awaitLock(by: Unfinished): void
}
