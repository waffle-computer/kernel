/** What `prepare.ts` adds to a program, as the Workers that run it need to know it. */
/** The global that holds the size of this run, in pages. */
export const PAGES = "__waffle_pages"
/** `memory.size` and `memory.grow` as functions, for the copies that a fork continues in. */
export const SIZE = "__waffle_size"
export const GROW = "__waffle_grow"
/** The table in which those copies find the two. */
export const SIZE_CALLS = "__waffle_size_calls"
export enum SizeCall {
  SIZE = 0,
  GROW = 1,
}
/** Gives the globals their first values, and answers how many pages the program had. */
export const RESET = "__waffle_reset"
/** Clears memory from one address to another. Both are multiples of `CLEAR_BLOCK`. */
export const CLEAR = "__waffle_clear"
export const CLEAR_BLOCK = 128
/** With a number after it, a function that answers one global. Only for checks. */
export const GLOBAL_PREFIX = "__waffle_global_"

/** The memory of an instance that has not run. */
export interface FirstMemory {
  readonly pages: number
  /** What is not zero in it: `bytes`, at the address `from`. */
  readonly from: number
  readonly bytes: Uint8Array
  /** How many those are. For a program that was prepared ahead they come from its first instance. */
  readonly length: number
}
