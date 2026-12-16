import {
  atomicLoad,
  call,
  count,
  DROP,
  guestModule,
  i32,
  i64,
  I32_EQ,
  load,
  local,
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
const I32_ADD = 0x6a
const I32_MUL = 0x6c
const ATOMIC_WAIT32 = [0xfe, 0x01, 2, 0]
/** A bounded wait between rechecks of a counter, so a missed wake only costs a recheck. */
const RECHECK_NS = 100_000_000n
const WORD_BYTES = 4
/** `runtime_proc.thread_exit`, the import libc calls before it wakes a joiner. */
const threadExitImport = { module: "runtime_proc", name: "thread_exit", params: [] }
/** Function index of `thread_exit` in the storm guest: after `thread-spawn`. */
const THREAD_EXIT_FUNCTION = 1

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
  answer: 4,
  /** The first spawn answer that was not a thread id; main traps after recording it. */
  refused: 8,
  /** Threads that started, counted by each before it waits for the rest of its round. */
  arrived: 12,
} as const

/** Wait until the word at `address` reaches the value `target` computes, rechecking on change. */
function awaitAtLeast(address: number, target: number[]) {
  const changed = i32(address).concat(atomicLoad(address), i64(RECHECK_NS), ATOMIC_WAIT32, DROP)
  return whileTrue(atomicLoad(address).concat(target, [I32_LT_S]), changed)
}

/**
 * Main runs `rounds` rounds of `threads` threads, the round's index as each start argument, and
 * joins each round before the next. A thread waits for its whole round to start, then announces
 * its exit and counts itself, as libc's exit announces before it wakes `pthread_join`, so main's
 * next round spawns while every exit of the last round is still on its way out. Every spawn must
 * succeed at once: a refusal is recorded and traps.
 */
export function stormModule(threads: number, rounds: number) {
  const p = stormLayout
  const spawnOne = (index: number) =>
    store(p.answer, spawn(index)).concat(
      when(
        load(p.answer).concat(i32(0), [I32_LE_S]),
        store(p.refused, load(p.answer)).concat([UNREACHABLE]),
      ),
    )
  const round = (index: number) =>
    Array.from({ length: threads }, () => spawnOne(index))
      .flat()
      .concat(awaitAtLeast(p.done, i32(threads * (index + 1))))
  const roundStarted = local(1).concat(i32(threads), [I32_MUL], i32(threads), [I32_ADD])
  return guestModule({
    imports: [spawnImport, threadExitImport],
    initial: Array.from({ length: rounds }, (_, index) => round(index)).flat(),
    secondary: count(p.arrived).concat(
      awaitAtLeast(p.arrived, roundStarted),
      call(THREAD_EXIT_FUNCTION),
      DROP,
      count(p.done),
    ),
  })
}
