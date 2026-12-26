/** What a program brings along to run JavaScript beside its Wasm module. The page names the module that has it. */
import type { GuestMemory } from "../abi/wire.ts"
import type { AdapterOptions } from "../page/types/programs.ts"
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
/** What a page has registered under a name. */
export interface PageAdapter extends AdapterOptions {
  readonly name: string
  /** Of a module whose default export is a `MakeAdapter`. Only the Workers that run or await programs with the adapter load it. */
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
  // Vite would warn that it can't tell what this is.
  const { default: make } = (await import(/* @vite-ignore */ url)) as { readonly default?: unknown }
  if (typeof make === "function") return make as MakeAdapter
  throw new TypeError("its default export is no function")
}
