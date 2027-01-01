/** What a program for several threads looks like. It is bundled with the code under test and runs in the thread of every actor. */
import type { PropertyLedger } from "../properties.ts"
import type { StepImports } from "./wasm.ts"

/** The kinds of notes that the scheduler makes by itself. A program has others, from 0 on. */
export enum Happened {
  /** `actor` was ended, and touches nothing any more. */
  DIED = -1,
  /**
   * Nobody could go on, and `actor` still waited for the word `b` in memory `a`, counted from 1, although it had changed. Only
   * its time limit can help.
   */
  MISSED = -2,
  /** The system took the processor away from `actor` for `a` microseconds, or it did something else, see `Context.busy`. */
  HELD = -3,
  /** The code of `actor` was cut off by an error, see `Context.cutOff`. The actor goes on, but only to tidy up when `a` is 1: it was ended. */
  CUT_OFF = -4,
  /** `actor` goes on after a `HELD`. It could have done so since the end of that time, and nobody has slept since then without a reason. */
  RESUMED = -5,
}
/** Something that the scheduler, a program or a `Watch` has written down. */
export interface Note {
  readonly actor: number
  /** A `Happened`, or a number of the program's own. */
  readonly kind: number
  readonly a: number
  readonly b: number
  readonly d: number
  /** Accesses that all actors had made by then, and the time in microseconds. */
  readonly step: number
  readonly at: number
}

/** Code in WebAssembly that the suite brings along, and the first memory under test, which it shares. */
export interface WasmContext {
  readonly memory: WebAssembly.Memory
  /** `sim` is what the module imports under that name, so that its accesses are steps. */
  readonly codes: Readonly<
    Record<string, { readonly module: WebAssembly.Module; readonly sim: StepImports }>
  >
  readonly numbers: Readonly<Record<string, number>>
}
/** The same code without steps. It is for the setup, before anybody starts, and for the checks, after the last one has ended. */
export interface WasmAlone {
  readonly memory: WebAssembly.Memory
  readonly modules: Readonly<Record<string, WebAssembly.Module>>
}
export interface Context<Plan> {
  readonly me: number
  readonly plan: Plan
  readonly memories: readonly SharedArrayBuffer[]
  /** Only in a suite that has such code. */
  readonly wasm?: WasmContext | undefined
  note(kind: number, a?: number, b?: number, d?: number): void
  /** Sends a message to another actor's event loop, and says what to do with those that come. */
  post(to: number, data: unknown): void
  receive(use: (from: number, data: unknown) => void): void
  /** A step that touches no memory under test: others may go on here, and this actor may end. */
  pause(): void
  /** Its thread does something else for so long, and nothing of this program. */
  busy(ms: number): void
  /** This actor is a page, so `Atomics.wait` throws from now on. */
  beMainThread(): void
  /**
   * `terminate()` on another actor, and when it is proven gone. Its code stops at one of its next accesses. With `goesOn` that access
   * throws, the code can catch it, and is gone only after so many accesses more or once it is done with its present event.
   */
  terminate(actor: number, goesOn?: number): void
  gone(actor: number): Promise<void>
  isGone(actor: number): boolean
  /** Another actor ends by itself after so many more accesses, and nobody is told but whoever waits for its end. */
  doom(actor: number, steps: number): void
  /**
   * This actor's code is cut off once, before the access after so many more, as by a full stack: the access throws, and the code can
   * catch that. `Infinity` takes it back.
   */
  cutOff(steps: number): void
  /** Whether that has thrown this, or the end of this actor. */
  wasCutOff(error: unknown): boolean
  /** Only the latter. */
  wasEnded(error: unknown): boolean
  /** The code has looked at something and acts on it with its next access. A good moment to put this actor aside. */
  atRisk(): void
}
/** Where a program says what it has looked at, what was wrong, and which rare states it has met. */
export type Rules = Pick<PropertyLedger, "always" | "sometimes">
/** What is left of a run in which everybody has finished or was ended. */
export interface Finished<Plan> {
  readonly plan: Plan
  readonly memories: readonly SharedArrayBuffer[]
  /** In the order in which it happened. */
  readonly notes: readonly Note[]
}
export interface Subject<Plan> {
  /** Sizes in bytes of the memories under test. They are empty when a run begins. */
  readonly sizes: readonly number[]
  /** Before anybody starts. `alone` is there in a suite that has code in WebAssembly. */
  setUp?(memories: readonly SharedArrayBuffer[], plan: Plan, alone?: WasmAlone): void
  act(context: Context<Plan>): void | Promise<void>
  check(rules: Rules, finished: Finished<Plan>, alone?: WasmAlone): void
  /**
   * Whether plain accesses to this word are no steps: nobody comes in between, no actor ends there, and no trace has them. For
   * words of which the suite tests nothing, when there are so many of them that hardly any step would be one that matters.
   */
  isQuiet?(memory: number, address: number): boolean
  /** Sees what an actor does to the first memory. Made anew in each actor's thread for every run. */
  watch?(watching: Watching): Watch
  /** What stands at an address, and what a kind of note means, for a trace that people read. */
  nameOf?(memory: number, address: number): string
  noteOf?(kind: number): string
}
/** Its calls are no steps, and nobody else has a turn meanwhile. */
export interface Watch {
  /** After an atomic access that changed a word. */
  changed(address: number, old: number, now: number): void
  /** After a plain store that changed a word, also when `fill` or a copy did it. Those of one, two or eight bytes are not told. */
  stored?(address: number, old: number, now: number): void
  /** After `Atomics.load`. */
  loaded?(address: number, value: number): void
  /** After TypeScript has read a word as `a[i]`. Reads of another size, copies and those of WebAssembly are not told. */
  read?(address: number, value: number): void
  /** After `Atomics.wait` has found that the word had changed, so this actor goes on at once. */
  staysAwake?(address: number): void
  /** Before this actor falls asleep until somebody wakes it for this word, or until its time limit. */
  sleeps(address: number, limitMs: number): void
  /** After this actor has woken these, which slept for this word. */
  wakes(address: number, actors: readonly number[]): void
}
export interface Watching {
  /** As in `Context`, for what no program can say of itself. */
  note(kind: number, a?: number, b?: number, d?: number): void
  atRisk(): void
  /** What a word says, which is no step. */
  peek(address: number): number
}
