import { DispatchFlags, RuntimeSignalMode } from "../core/control/signal-restart.js"
import { Signal } from "../proc/types.js"
import {
  atomicLoad,
  call,
  count,
  DROP,
  END,
  guestModule,
  i32,
  i64,
  I32_EQ,
  load,
  local,
  requireEqual,
  retryWhileRefused,
  role,
  signal,
  spawn,
  spawnImport,
  store,
  UNREACHABLE,
  wait32,
  when,
  whileTrue,
} from "./threads-guest-module.js"

// Generated guests for the thread-limit cases. Each meets the page at fixed words of its own
// process memory; the layouts below name them.

const I32_LT_S = 0x48
const I32_LE_S = 0x4c
const IF_I32 = [0x04, 0x7f]
const ELSE = 0x05
const ATOMIC_WAIT32 = [0xfe, 0x01, 2, 0]
/** A bounded wait between rechecks of a counter, so a missed wake only costs a recheck. */
const RECHECK_NS = 100_000_000n
const WORD_BYTES = 4

const Role = { PARKED: 1, RETURNING: 2 } as const

/** What the page writes to `holdLayout.retry`. */
export const RetryWord = { RETRY: 1, SKIP: 2 } as const

/**
 * Spawns tried past a full cap. Each must be refused at once: as many waits of even the page's
 * stop bound (`THREAD_IMAGE_STOP_WAIT_MS`) would outlast the browser case's hang cap.
 */
export const REFUSED_ATTEMPTS = 33

export const holdLayout = {
  /** The answer to the first spawn past `threads`. */
  extra: 0,
  filled: 4,
  returnGate: 8,
  retry: 12,
  replacement: 16,
  recorded: 20,
  finish: 24,
  /** Threads that entered, counted by each thread as it starts. */
  entered: 28,
  /** Words nothing writes: parked threads wait on one, retries back off on the other. */
  parked: 32,
  backoff: 36,
  refusals: 40,
  /** One answer per spawned thread. */
  results: 1024,
  /** The answers to the spawns past `threads` after the first. */
  extras: 2048,
} as const

/**
 * Main spawns `threads` threads that park, the first of which returns once the page opens its
 * gate, then spawns `REFUSED_ATTEMPTS` more times and keeps those answers. When the page says retry, it spawns again
 * after short backoffs until a place frees up. It returns at the page's finish, which ends every
 * parked thread.
 */
export function holdModule(threads: number) {
  const p = holdLayout
  const fill = Array.from({ length: threads }, (_, index) =>
    store(p.results + index * WORD_BYTES, spawn(index === 0 ? Role.RETURNING : Role.PARKED)),
  ).flat()
  const retry = retryWhileRefused(p.replacement, spawn(Role.PARKED), p.backoff, p.refusals)
  const extras = Array.from({ length: REFUSED_ATTEMPTS - 1 }, (_, index) =>
    store(p.extras + index * WORD_BYTES, spawn(Role.PARKED)),
  ).flat()
  return guestModule({
    imports: [spawnImport],
    initial: fill.concat(
      store(p.extra, spawn(Role.PARKED)),
      extras,
      signal(p.filled),
      wait32(p.retry),
      when(load(p.retry).concat(i32(RetryWord.RETRY), [I32_EQ]), retry.concat(signal(p.recorded))),
      wait32(p.finish),
    ),
    secondary: count(p.entered).concat(
      role(Role.RETURNING, wait32(p.returnGate)),
      wait32(p.parked),
    ),
  })
}

export const stormLayout = {
  /** Threads that ran, counted by each before it returns. */
  done: 0,
  /** The first spawn answer that was not a thread id; main traps after recording it. */
  refused: 8,
  /** The last round main canceled, counted from 1. */
  canceled: 16,
  /** Threads that started, counted by each before it waits. */
  entered: 20,
  /** A word nothing writes: only SIGCANCEL ends a thread's wait on it. */
  parked: 24,
  /** SIGCANCEL claims the dispatcher answered. */
  claims: 28,
  /** `claim_signal`'s record. */
  info: 64,
  /** One spawn answer per thread of the current round. */
  threads: 1024,
} as const

/** libc's SIGCANCEL, the first signal the kernel numbers real-time. */
const SIGCANCEL = Signal.SIGRTMIN
const StormImport = {
  SPAWN: 0,
  SIGNAL: 1,
  THREAD_KILL: 2,
  CLAIM_SIGNAL: 3,
  THREAD_EXIT: 4,
} as const
const stormImports = [
  spawnImport,
  { module: "runtime_proc", name: "signal", params: [0x7f, 0x7f] },
  { module: "runtime_proc", name: "thread_kill", params: [0x7f, 0x7f] },
  { module: "runtime_proc", name: "claim_signal", params: [0x7f] },
  // The import libc's exit calls before it wakes a joiner.
  { module: "runtime_proc", name: "thread_exit", params: [] },
]

/** Wait until the word at `address` reaches the value `target` computes, rechecking on change. */
function awaitAtLeast(address: number, target: number[]) {
  const changed = i32(address).concat(atomicLoad(address), i64(RECHECK_NS), ATOMIC_WAIT32, DROP)
  return whileTrue(atomicLoad(address).concat(target, [I32_LT_S]), changed)
}

/**
 * Main runs `rounds` rounds of `threads` threads and cancels and joins each round before the next,
 * the way libc's deferred `pthread_cancel` does. Each thread waits on a word nothing writes until
 * its round is canceled. Main stores the round in `canceled`, then sends every thread SIGCANCEL
 * through `runtime_proc.thread_kill`; the signal ends the wait, the exported dispatcher claims it,
 * and the thread finds its round canceled. It then announces its exit and counts itself, as libc's
 * exit announces before it wakes `pthread_join`, so main's next round spawns while every exit of
 * the last round is still on its way out. Every spawn must succeed at once: a refusal is recorded
 * and traps.
 */
export function stormModule(threads: number, rounds: number) {
  const p = stormLayout
  const slots = Array.from({ length: threads }, (_, index) => p.threads + index * WORD_BYTES)
  const spawnOne = (slot: number, ordinal: number) =>
    store(slot, spawn(ordinal)).concat(
      when(
        load(slot).concat(i32(0), [I32_LE_S]),
        store(p.refused, load(slot)).concat([UNREACHABLE]),
      ),
    )
  const cancel = (slot: number) =>
    load(slot).concat(i32(SIGCANCEL), call(StormImport.THREAD_KILL), DROP)
  const round = (index: number) => {
    const ordinal = index + 1
    return slots
      .flatMap((slot) => spawnOne(slot, ordinal))
      .concat(
        awaitAtLeast(p.entered, i32(threads * ordinal)),
        signal(p.canceled, ordinal),
        slots.flatMap(cancel),
        awaitAtLeast(p.done, i32(threads * ordinal)),
      )
  }
  const install = requireEqual(
    i32(SIGCANCEL).concat(i32(RuntimeSignalMode.HANDLE), call(StormImport.SIGNAL)),
    0,
  )
  // A thread's start argument is its round, counted from 1.
  const waitForCancel = whileTrue(
    atomicLoad(p.canceled).concat(local(1), [I32_LT_S]),
    wait32(p.parked),
  )
  const claimed = i32(p.info).concat(call(StormImport.CLAIM_SIGNAL), i32(SIGCANCEL), [I32_EQ])
  return guestModule({
    imports: stormImports,
    initial: install.concat(Array.from({ length: rounds }, (_, index) => round(index)).flat()),
    secondary: count(p.entered).concat(
      waitForCancel,
      call(StormImport.THREAD_EXIT),
      DROP,
      count(p.done),
    ),
    dispatch: claimed.concat(
      IF_I32,
      count(p.claims),
      i32(DispatchFlags.RAN),
      [ELSE],
      i32(DispatchFlags.NONE),
      [END],
    ),
  })
}
