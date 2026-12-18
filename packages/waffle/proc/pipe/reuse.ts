import {
  Int32ArrayConstructor,
  atomicsCompareExchange,
  atomicsLoad,
  atomicsStore,
  objectFreeze,
} from "../intrinsics.ts"
import { PipeLifetime, notify, type PipeLifetimeState } from "./control.js"
import type { PipeLimits } from "./ring.js"

/**
 * One word in a pipe buffer's header says which pipe the buffer serves now. Its low bits hold a
 * `BufferState`, the rest count the pipes it has served. The program that made a buffer may use it
 * for another pipe only after the page marked it `RETURNED`, which it does once nothing can still
 * run code on the old pipe. See docs/shared-memory.md.
 */
export const BUFFER_USE_AT = 52
const BufferState = objectFreeze({
  /** Its maker does not want it back. */
  UNTRACKED: 0,
  IN_USE: 1,
  RETURNED: 2,
  /** In use, and its maker sleeps until it is returned. */
  WANTED: 3,
} as const)
const STATE_MASK = 3
const USE_SHIFT = 2
/** What `PipeSharedHandle.use` is for the first pipe in a buffer. */
export const FIRST_USE = 0

/** A pipe buffer and which of its pipes a handle names. */
export interface PipeBufferUse {
  readonly buffer: SharedArrayBuffer
  readonly use: number
}
/** The two words one end of a pipe shares with every copy of that end. */
export interface PipeEndCells {
  /** See `lifetimeWord`. */
  readonly lifetime: SharedArrayBuffer
  readonly fdflags: SharedArrayBuffer
}
/** The cells of the first read end and the first write end of a pipe. */
export interface PipeCells {
  readonly read: PipeEndCells
  readonly write: PipeEndCells
}
/** What a new pipe is made of. */
export interface PipeParts extends PipeBufferUse {
  /** Blank, for the ends its maker takes first. Without them each end allocates its own. */
  readonly cells?: PipeCells
}
/** Where a Worker that makes pipes gets their parts. */
export interface PipeBufferSource {
  /** Blank parts for a pipe with these limits. */
  acquire(limits: PipeLimits): PipeParts
}

function useWord(buffer: SharedArrayBuffer): Int32Array {
  return new Int32ArrayConstructor(buffer, BUFFER_USE_AT, 1)
}
function stateOf(word: number): number {
  return word & STATE_MASK
}
function useOf(word: number): number {
  return word >>> USE_SHIFT
}

/**
 * The word an end's lifetime cell holds while the end is `lifetime`. It names the pipe too: a cell
 * is used again with its buffer, and an end of an old pipe must not close one of the new.
 */
export function lifetimeWord(use: number, lifetime: PipeLifetimeState): number {
  return (use << USE_SHIFT) | lifetime
}
/** Whether `word` is of an end of pipe `use` that nothing closed. */
export function lifetimeOpen(word: number, use: number): boolean {
  return useOf(word) === use && stateOf(word) !== PipeLifetime.CLOSED
}
/** Whether `buffer` still serves the pipe `use` names. False from the moment it is returned. */
export function servesUse({ buffer, use }: PipeBufferUse): boolean {
  const word = atomicsLoad(useWord(buffer), 0)
  return useOf(word) === use && stateOf(word) !== BufferState.RETURNED
}
/** Whether the pipe's maker wants its buffer back. */
export function wantsReturn({ buffer, use }: PipeBufferUse): boolean {
  const word = atomicsLoad(useWord(buffer), 0)
  return (
    useOf(word) === use &&
    (stateOf(word) === BufferState.IN_USE || stateOf(word) === BufferState.WANTED)
  )
}
/** The page: nothing can touch this pipe any more. Wakes its maker if it waits for the buffer. */
export function returnPipeBuffer(pipe: PipeBufferUse, wake: Int32Array): void {
  const word = useWord(pipe.buffer)
  for (;;) {
    const current = atomicsLoad(word, 0)
    const state = stateOf(current)
    if (useOf(current) !== pipe.use) return
    if (state !== BufferState.IN_USE && state !== BufferState.WANTED) return
    const returned = (pipe.use << USE_SHIFT) | BufferState.RETURNED
    if (atomicsCompareExchange(word, 0, current, returned) !== current) continue
    if (state === BufferState.WANTED) notify(wake)
    return
  }
}
/** The maker: ask for the buffer back when this pipe ends, starting with a new buffer. */
export function trackPipeBuffer(buffer: SharedArrayBuffer): void {
  atomicsStore(useWord(buffer), 0, BufferState.IN_USE)
}
/** The maker, before it sleeps: ask the page for a wake with the return. */
export function wantPipeBuffer(buffer: SharedArrayBuffer): void {
  const word = useWord(buffer)
  const current = atomicsLoad(word, 0)
  if (stateOf(current) !== BufferState.IN_USE) return
  atomicsCompareExchange(word, 0, current, current | BufferState.WANTED)
}
/** The maker: take a returned buffer for its next pipe. Returns that pipe's use, if it was. */
export function reclaimPipeBuffer(buffer: SharedArrayBuffer): number | undefined {
  const word = useWord(buffer)
  const current = atomicsLoad(word, 0)
  if (stateOf(current) !== BufferState.RETURNED) return undefined
  const use = useOf(current) + 1
  // First, so a late close by the page of an end of the old pipe already sees another use.
  atomicsStore(word, 0, (use << USE_SHIFT) | BufferState.IN_USE)
  return use
}
