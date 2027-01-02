/** What `prepare.ts` adds to a program, as the Workers that run it need to know it. */
/** How many bytes a page of a memory has. */
export const PAGE = 65536
/** Most pages a 32-bit memory can have. */
export const PAGE_LIMIT = 65536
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
  /** The same as `Ask.PAUSE`. Only a program from outside has a place for it. */
  PAUSE = 3,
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
/** Where a thread begins, and the same for a program from outside with a start function. */
export const THREAD_ENTRY = "wasi_thread_start"
export const THREAD = "__waffle_thread"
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
  /** How many a program with threads may have, when that is more than others may, see `admittedMaximumPages`. */
  readonly most?: number
  /** What is not zero in it: `bytes`, at the address `from`. */
  readonly from: number
  readonly bytes: Uint8Array
  /**
   * How many those are. For a program that was prepared ahead they come from its first instance. In a shared memory each
   * instance puts them there, so then `bytes` stays empty.
   */
  readonly length: number
}

/** A program that is ready to be compiled. */
export interface Prepared {
  /** Private integer exports added for the compiler, never written into a packed file. */
  readonly registers?: number | undefined
  readonly bytes: Uint8Array<ArrayBuffer>
  readonly first: FirstMemory
  /** The memory that each instance gets. Undefined when it is shared. */
  readonly outside: OutsideMemory | undefined
  /** False when a run changes something that the new functions do not put back, so an instance can run it only once. */
  readonly again: boolean
  /** Its memory is shared, and does not belong to its instance. */
  readonly shared: boolean
  /** Whether it asks if its turn is over, beside its loop checks. */
  readonly long: boolean
  /** What its tables take in each instance at most, in pages. Only counted for a program that nobody vouches for. */
  readonly tables: number
}
/** The same before it is put together, see `Module.pieces`. */
export interface InPieces extends Omit<Prepared, "bytes"> {
  readonly pieces: readonly Uint8Array[]
}
