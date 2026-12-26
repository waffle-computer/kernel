/**
 * What the scheduler knows, in a shared buffer beside the memory under test. Only the actor whose turn it is reads or
 * writes it, so all of it but the turns themselves is plain memory.
 */
export const MAX_ACTORS = 24
export const NEVER = 0x7fffffff

export enum C {
  /** The number of the run. Raising it starts the next one. */
  RUN = 0,
  /** Threads that have finished with the run, and actors that wait for its first turn. */
  PARKED = 1,
  READY = 2,
  END = 3,
  /** Accesses so far, and how many a run may make. */
  STEPS = 4,
  LIMIT = 5,
  POLICY = 6,
  /** States of the two sources of numbers: who goes on, and how a stopped Worker dies. */
  SCHEDULE = 7,
  FAULTS = 8,
  /** Chances out of 2 ** 32 that another actor goes on before a plain or an atomic access. */
  PLAIN_ODDS = 9,
  ATOMIC_ODDS = 10,
  ACTORS = 11,
  /** Actors that have to finish before the run is over. */
  UNFINISHED = 12,
  /** Orders the waits, because `notify` wakes the oldest one. */
  ORDER = 13,
  SWITCHES = 14,
  NOTES = 15,
  TRACED = 16,
  /** 1 to keep the last accesses, not only the hash of all. */
  KEEP = 17,
  HASH_A = 18,
  HASH_B = 19,
  /** The next lower priority to give away. */
  LOWEST = 20,
  /** The lengths of the error that ended the run, and of the case. */
  MESSAGE = 21,
  CASE = 22,
  /** Sleeping actors that were told to stop. */
  DYING = 23,
  /** Accesses of actors that only ask for the same word again. They have a limit of their own. */
  SPINS = 24,
  /** Messages sent so far, and the bytes of their texts. */
  MAILS = 25,
  MAIL_BYTES = 26,
  /** The rows of waiters that were ever used. Those behind them are free. */
  WAITING = 27,
  /** Times that somebody was put aside. */
  PAUSES = 28,
  /** 1 once an actor had an error that nobody handles. `MESSAGE` belongs to the first one. */
  REPORTED = 29,
  WORDS = 32,
}
export enum A {
  /** 1 when it may go on. The one word that threads really wait for. */
  TURN = 0,
  STATUS = 1,
  RESULT = 2,
  STEPS = 3,
  /** The access before which it dies. */
  DIES_AT = 4,
  PRIORITY = 5,
  UNFINISHED = 6,
  /** Set while it sleeps and has been told to stop. */
  DYING = 7,
  /** So many accesses its code may make once it was cut off by its end. With 0 it is gone at once. */
  GOES_ON = 8,
  /** Set in the middle of a call of the browser itself, where it does not end. */
  INSIDE = 9,
  /** 1 once its thread has ended, so that this actor needs another one. */
  LOST = 10,
  WORDS = 16,
}
/** What stands in `A.TURN`. */
export enum Turn {
  ANOTHERS = 0,
  OURS = 1,
}
export enum Status {
  ABSENT = 0,
  RUNNABLE = 1,
  /** In `Atomics.wait`. */
  ASLEEP = 2,
  /** Its event loop has nothing to do. */
  IDLE = 3,
  DONE = 4,
  DEAD = 5,
  /** The system runs something else instead of its thread. */
  PAUSED = 6,
}
export enum Result {
  NONE = 0,
  OK = 1,
  TIMED_OUT = 2,
}
/** Somebody who waits for a word. */
export enum Q {
  STATE = 0,
  ACTOR = 1,
  MEMORY = 2,
  ADDRESS = 3,
  ORDER = 4,
  /** What stood there when the wait began. */
  VALUE = 5,
  /** 1 once it is noted that the word changed and nobody was told. */
  MISSED = 6,
  WORDS = 8,
}
export enum WaiterState {
  FREE = 0,
  /** Its thread sleeps. */
  SYNC = 1,
  /** It has a promise. */
  ASYNC = 2,
  /** The promise is to be settled. */
  NOTIFIED = 3,
}
/** How a run ended. */
export enum End {
  NONE = 0,
  FINISHED = 1,
  /** Nobody can go on, and no time limit will help. */
  STUCK = 2,
  /** It has made as many accesses as it may. */
  ENDLESS = 3,
  /** An error that nobody handled. */
  THREW = 4,
}
export enum Policy {
  /** Go on with the same actor, unless the odds say otherwise. */
  RANDOM = 0,
  /** The one with the highest priority goes on, and a few times in a run the running one becomes the lowest. */
  PRIORITY = 1,
  /** Only the switches that the case names. */
  SCRIPT = 2,
}
/** Times in milliseconds. */
export enum T {
  CLOCK = 0,
  /** Per actor: when its wait ends by itself, and when it dies asleep. */
  DEADLINE = 4,
  DIES_BY = DEADLINE + MAX_ACTORS,
  WORDS = DIES_BY + MAX_ACTORS,
}
/** Room for whoever waits again and again and never takes its earlier waits back. */
export const WAITERS = 512
export const CHANGE_POINTS = 16
export const SWITCH_WORDS = 3
export const MAX_SWITCHES = 1 << 16
/** Who, before which of its accesses, and for how many microseconds. */
export const PAUSE_WORDS = 3
export const MAX_PAUSES = 1 << 10
export const NOTE_WORDS = 7
export const MAX_NOTES = 1 << 15
export const TRACE_WORDS = 5
/** The last ones of a run, because it ends with what is wrong. */
export const MAX_TRACED = 1 << 18

export const ACTORS_AT = C.WORDS
export const WAITERS_AT = ACTORS_AT + MAX_ACTORS * A.WORDS
export const POINTS_AT = WAITERS_AT + WAITERS * Q.WORDS
export const SWITCHES_AT = POINTS_AT + CHANGE_POINTS
export const PAUSES_AT = SWITCHES_AT + MAX_SWITCHES * SWITCH_WORDS
export const NOTES_AT = PAUSES_AT + MAX_PAUSES * PAUSE_WORDS
export const TRACE_AT = NOTES_AT + MAX_NOTES * NOTE_WORDS
export const MAIL_WORDS = 5
export const MAX_MAILS = 1 << 12
export const MAIL_AT = TRACE_AT + MAX_TRACED * TRACE_WORDS
const CONTROL_WORDS = MAIL_AT + MAX_MAILS * MAIL_WORDS
const TEXT_BYTES = 1 << 24

export interface ControlMemory {
  readonly words: SharedArrayBuffer
  readonly times: SharedArrayBuffer
  /** The case as JSON, and what went wrong. */
  readonly case: SharedArrayBuffer
  readonly message: SharedArrayBuffer
  /** The texts of messages between actors. */
  readonly mail: SharedArrayBuffer
}
export function controlMemory(): ControlMemory {
  return {
    words: new SharedArrayBuffer(CONTROL_WORDS * Int32Array.BYTES_PER_ELEMENT),
    times: new SharedArrayBuffer(T.WORDS * Float64Array.BYTES_PER_ELEMENT),
    case: new SharedArrayBuffer(TEXT_BYTES),
    message: new SharedArrayBuffer(TEXT_BYTES),
    mail: new SharedArrayBuffer(TEXT_BYTES),
  }
}

export function writeText(
  words: Int32Array,
  length: C,
  into: SharedArrayBuffer,
  text: string,
): void {
  // `encodeInto` refuses shared memory.
  const bytes = new TextEncoder().encode(text).subarray(0, into.byteLength)
  new Uint8Array(into).set(bytes)
  words[length] = bytes.length
}
export function readText(words: Int32Array, length: C, from: SharedArrayBuffer): string {
  return new TextDecoder().decode(new Uint8Array(from).slice(0, words[length]!))
}

/** Mulberry32 over a word of the control buffer. Answers 32 bits. */
export function draw(words: Int32Array, state: C.SCHEDULE | C.FAULTS): number {
  const next = (words[state]! + 0x6d2b79f5) | 0
  words[state] = next
  let mixed = Math.imul(next ^ (next >>> 15), next | 1)
  mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61)
  return (mixed ^ (mixed >>> 14)) >>> 0
}
export function below(words: Int32Array, state: C.SCHEDULE | C.FAULTS, bound: number): number {
  return Math.floor((draw(words, state) / 2 ** 32) * bound)
}
