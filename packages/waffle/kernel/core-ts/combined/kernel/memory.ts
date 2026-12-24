/**
 * The one shared memory of the kernel: its tables with the rows of processes last, the small rings of pipes, blocks of
 * shared bytes, and then the file store. It is no Wasm memory, because WebKit has only eight fast ones for a page, and
 * programs need them.
 */
import { sharedNow } from "../../../../store/clock.ts"
import { LAB_SIZES, type Layout, layoutOf } from "../../files/src/shared/layout.ts"
import { BLOCK_BYTES, G, MASK_WORDS, MAX_WORKERS, MOST_BLOCKS, MOST_PIPES, MOST_PROCS, P, PROC_BASE, SMALL_PIPE_BYTES, WORD_BYTES } from "./layout.ts"

/** What a page can choose when it starts. */
export interface Sizes {
  /** Rows for processes and threads. */
  readonly processes?: number
  readonly pipes?: number
  /** Blocks of 64 KiB for full pipes, the arguments of programs, terminals and copies for a fork. */
  readonly blocks?: number
  /** Pages of 4 KiB for the bytes of files. */
  readonly pages?: number
  /** Files in memory at the same time, with room for twice as many names. Others leave it and come back. */
  readonly rows?: number
}
/** The numbers that were chosen, and what they move. */
export interface KernelLayout extends Layout {
  readonly processes: number
  readonly pipes: number
  readonly blocks: number
  /** Words of a mask of processes that can have a bit. */
  readonly maskWords: number
  /** Where the small rings and the blocks begin, in bytes. */
  readonly ringBytes: number
  readonly blockBytes: number
}
/** Whoever can ask the disk for something: Workers, the page and the disk Worker in the first rows, then processes. */
export const FIRST_PROCESS_LOAD = 2 * MAX_WORKERS
const BITS = 32
const FEWEST_PROCS = 32

const isBetween = (value: number, least: number, most: number): boolean => Number.isInteger(value) && value >= least && value <= most
const upTo = (value: number, unit: number): number => Math.ceil(value / unit) * unit

export function kernelLayout({ processes = 128, pipes = 1024, blocks = 96, pages = LAB_SIZES.pages, rows = LAB_SIZES.inodes }: Sizes = {}): KernelLayout {
  if (!isBetween(processes, FEWEST_PROCS, MOST_PROCS)) throw new RangeError(`${processes} processes: from ${FEWEST_PROCS} to ${MOST_PROCS} are possible`)
  if (!isBetween(pipes, 16, MOST_PIPES)) throw new RangeError(`${pipes} pipes: from 16 to ${MOST_PIPES} are possible`)
  if (!isBetween(blocks, 32, MOST_BLOCKS)) throw new RangeError(`${blocks} blocks: from 32 to ${MOST_BLOCKS} are possible`)
  const ringBytes = upTo((PROC_BASE + processes * P.WORDS) * WORD_BYTES, SMALL_PIPE_BYTES)
  const blockBytes = upTo(ringBytes + pipes * SMALL_PIPE_BYTES, BLOCK_BYTES)
  const store = layoutOf({ ...LAB_SIZES, pages, inodes: rows, dentries: rows * 2, loads: FIRST_PROCESS_LOAD + processes }, (blockBytes + blocks * BLOCK_BYTES) / WORD_BYTES)
  return { ...store, processes, pipes, blocks, maskWords: Math.min(MASK_WORDS, Math.ceil(processes / BITS)), ringBytes, blockBytes }
}
export const beganIn = (memory: SharedArrayBuffer): Float64Array => new Float64Array(memory, G.Began * WORD_BYTES, 1)
/** With its memory the system begins. The page makes that, and all Workers for programs take their clock from the page. */
export function begin(memory: SharedArrayBuffer): SharedArrayBuffer {
  beganIn(memory)[0] = sharedNow()
  return memory
}
export const newMemory = (at: KernelLayout): SharedArrayBuffer => begin(new SharedArrayBuffer(at.base * WORD_BYTES + at.bytes))
