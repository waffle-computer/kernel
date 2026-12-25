/** What a program brings along to run JavaScript beside its Wasm module. The page names the module that has it. */
import type { GuestMemory } from "../abi/wire.ts"
import type { LaneCalls } from "./caller.ts"

export interface Adapter {
  /** They come before the lane's own. */
  readonly imports: Readonly<Record<string, Readonly<Record<string, WebAssembly.ImportValue>>>>
  /** Runs the program's handlers for one signal that waits, in place of a dispatcher in its module. */
  readonly dispatch?: () => number
  /** Before `_start`. */
  start?(exports: WebAssembly.Exports): void
  /** After `_start` has returned. Answers the exit status, when the program is really over. */
  after?(instance: WebAssembly.Instance): Promise<number>
}
export type MakeAdapter = (guest: GuestMemory, lane: LaneCalls) => Adapter
/** A program that starts with an adapter, as its page sees it. */
export interface ConnectedProgram {
  readonly pid: number
  /** As `getppid` says it. The page has a process of its own, which is the parent of what it starts. */
  readonly parentPid: number
  /** `lane.port` of the adapter is its other end. The scripts of the program can use that too, so check whatever comes. */
  readonly port: MessagePort
  /** Aborted when nothing of the program runs any more, however it ended. So it writes to no memory that it shares from then on. */
  readonly ended: AbortSignal
  /**
   * Ends the process as SIGKILL does, and its Worker in the same step. The `kill` of a command needs more turns of the page's event
   * loop, which a program that sends without end may never leave it.
   */
  kill(): void
}
export interface AdapterOptions {
  /**
   * Gives each program that starts with the adapter a port to the page. It is called before the first instruction of the program,
   * and again when an `exec` starts another one in the same process, whose `pid` stays. When it throws, the program doesn't start.
   */
  readonly connect?: ((program: ConnectedProgram) => void) | undefined
}
/** What a page has registered under a name. */
export interface PageAdapter extends AdapterOptions {
  readonly name: string
  /** Of a module whose default export is a `MakeAdapter`. Only the Workers of programs that have the adapter load it. */
  readonly url: string
}
/** As the Workers know it. The page gives no number twice. */
export interface NumberedAdapter {
  readonly number: number
  readonly url: string
  /** Its programs wait for a port from the page. */
  readonly connects: boolean
}

/** Of anything that JavaScript of others has thrown. An object without a prototype has no text, and would throw again. */
export function textOf(error: unknown): string {
  try {
    return String(error)
  } catch {
    return "something without a text was thrown"
  }
}

/** Rejects when the module doesn't load, or has no such export. */
export async function makerAt(url: string): Promise<MakeAdapter> {
  const { default: make } = (await import(url)) as { readonly default?: unknown }
  if (typeof make === "function") return make as MakeAdapter
  throw new TypeError("its default export is no function")
}
