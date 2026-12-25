/** What `prepare.ts` adds to a program, as the Workers that run it need to know it. */
/** The global that holds the size of this run, in pages. */
export const PAGES = "__waffle_pages"
/** `memory.size` and `memory.grow` as functions, for the copies that a fork continues in. */
export const SIZE = "__waffle_size"
export const GROW = "__waffle_grow"
/** The table in which those copies find the two. A program with a shared memory finds them there itself. */
export const SIZE_CALLS = "__waffle_size_calls"
export enum SizeCall {
  SIZE = 0,
  GROW = 1,
  /** Wake threads that wait for an address: the address, how many, and the offset of the instruction. */
  WAKE = 2,
}
/** Fills the memory of a program with a shared one, if it is all zero. The engine does not call it, the kernel does. */
export const START = "__waffle_start"
/** Gives the globals their first values, and answers how many pages the program had. */
export const RESET = "__waffle_reset"
/** Clears memory from one address to another. Both are multiples of `CLEAR_BLOCK`. */
export const CLEAR = "__waffle_clear"
export const CLEAR_BLOCK = 128
/** Where a program begins. */
export const ENTRY = "_start"
/** Of a program with a start function: calls that, and then `ENTRY`. */
export const MAIN = "__waffle_main"
/** With a number after it, a function that answers one global. Only for checks. */
export const GLOBAL_PREFIX = "__waffle_global_"

/** The table with the functions that ask the kernel. The host puts them there. */
export const ASK = "__waffle_ask"
export enum Ask {
  /** Is the turn over? It gets the bytes that were moved since the last time. */
  PAUSE = 0,
  /** Make the memory so many pages larger. 0 is no. */
  GROW = 1,
}
export const ASK_COUNT = 2

/** The memory that the kernel makes for each instance of a program, in pages. Both numbers are the program's. */
export interface OutsideMemory {
  readonly initial: number
  readonly maximum: number | undefined
}
/** The import that gets it. */
export const MEMORY_IMPORT = ["env", "memory"] as const

/** The memory of an instance that has not run. */
export interface FirstMemory {
  readonly pages: number
  /** What is not zero in it: `bytes`, at the address `from`. */
  readonly from: number
  readonly bytes: Uint8Array
  /** How many those are. For a program that was prepared ahead they come from its first instance. */
  readonly length: number
}
