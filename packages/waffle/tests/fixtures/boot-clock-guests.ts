import wabt from "wabt"
import {
  BOOT_CLOCK_CHILD,
  BOOT_CLOCK_PARENT,
  BOOT_CLOCK_PROBE,
  BOOT_CLOCK_START,
  BOOT_CLOCK_THREADS,
  BOOT_CLOCK_TIMERS,
  ProbeLayout,
  RelayLayout,
  StartLayout,
  ThreadLayout,
  TIMER_OFFSET_NS,
  TimerLayout,
} from "./boot-clock-e2e.js"

const NS_PER_MS = 1_000_000n
/** How long the parent runs before it starts the child, so their Workers start this far apart. */
const PARENT_LEAD_NS = 300n * NS_PER_MS
/** The child's deadline: this far past its first reading. */
const CHILD_DEADLINE_NS = 100n * NS_PER_MS
/** How long the threaded guest's main thread runs before it starts its pthread. */
const THREAD_LEAD_NS = 300n * NS_PER_MS
const CLOCK_MONOTONIC = 1
const SIGEV_NONE = 1
const TIMER_ABSTIME = 1
const NS_PER_SECOND = 1_000_000_000n

const PROBE_OUT = 4096
const RELAY_OUT = 128
/** The parent's pipes: the first carries the child's readings back, the second the parent's. */
const FROM_CHILD = { read: 4, write: 5 }
const TO_CHILD = { read: 6, write: 7 }

function data(value: string): string {
  return Array.from(
    new TextEncoder().encode(value),
    (byte) => "\\" + byte.toString(16).padStart(2, "0"),
  ).join("")
}

const IMPORTS = `
  (import "wasi_snapshot_preview1" "clock_time_get" (func $clock (param i32 i64 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
  (import "wasi_snapshot_preview1" "poll_oneoff" (func $poll (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))`

// Scratch: iovec at 0, transferred count at 8, poll subscription at 256, event at 320.
const HELPERS = `
  (func $now (param $ptr i32)
    (if (call $clock (i32.const 1) (i64.const 1) (local.get $ptr)) (then (call $exit (i32.const 90)))))
  (func $writeAll (param $fd i32) (param $ptr i32) (param $len i32)
    (loop $again
      (i32.store (i32.const 0) (local.get $ptr))
      (i32.store (i32.const 4) (local.get $len))
      (if (call $fd_write (local.get $fd) (i32.const 0) (i32.const 1) (i32.const 8))
        (then (call $exit (i32.const 91))))
      (local.set $ptr (i32.add (local.get $ptr) (i32.load (i32.const 8))))
      (local.set $len (i32.sub (local.get $len) (i32.load (i32.const 8))))
      (br_if $again (local.get $len))))
  (func $readAll (param $fd i32) (param $ptr i32) (param $len i32)
    (loop $again
      (i32.store (i32.const 0) (local.get $ptr))
      (i32.store (i32.const 4) (local.get $len))
      (if (call $fd_read (local.get $fd) (i32.const 0) (i32.const 1) (i32.const 8))
        (then (call $exit (i32.const 92))))
      (if (i32.eqz (i32.load (i32.const 8))) (then (call $exit (i32.const 93))))
      (local.set $ptr (i32.add (local.get $ptr) (i32.load (i32.const 8))))
      (local.set $len (i32.sub (local.get $len) (i32.load (i32.const 8))))
      (br_if $again (local.get $len))))
  (func $sleep (param $timeout i64) (param $abstime i32)
    (i32.store8 (i32.const 264) (i32.const 0))
    (i32.store (i32.const 272) (i32.const 1))
    (i64.store (i32.const 280) (local.get $timeout))
    (i64.store (i32.const 288) (i64.const 0))
    (i32.store16 (i32.const 296) (local.get $abstime))
    (if (call $poll (i32.const 256) (i32.const 320) (i32.const 1) (i32.const 352))
      (then (call $exit (i32.const 94)))))`

const PROBE_WAT = `(module ${IMPORTS}
  (import "wasi_snapshot_preview1" "path_open"
    (func $open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
  (memory (export "memory") 1)
  (data (i32.const 1024) "proc/uptime")
  (data (i32.const 1040) "proc/self/stat")
  ${HELPERS}
  (func $slurp (param $path i32) (param $pathLen i32) (param $buf i32) (param $cap i32) (result i32)
    (local $fd i32)
    (local $total i32)
    (if (call $open (i32.const 3) (i32.const 1) (local.get $path) (local.get $pathLen)
          (i32.const 0) (i64.const 2) (i64.const 0) (i32.const 0) (i32.const 16))
      (then (call $exit (i32.const 95))))
    (local.set $fd (i32.load (i32.const 16)))
    (loop $again
      (i32.store (i32.const 0) (i32.add (local.get $buf) (local.get $total)))
      (i32.store (i32.const 4) (i32.sub (local.get $cap) (local.get $total)))
      (if (call $fd_read (local.get $fd) (i32.const 0) (i32.const 1) (i32.const 8))
        (then (call $exit (i32.const 96))))
      (local.set $total (i32.add (local.get $total) (i32.load (i32.const 8))))
      (br_if $again (i32.and
        (i32.ne (i32.load (i32.const 8)) (i32.const 0))
        (i32.lt_u (local.get $total) (local.get $cap)))))
    (drop (call $fd_close (local.get $fd)))
    (local.get $total))
  (func (export "_start")
    (call $now (i32.const ${PROBE_OUT + ProbeLayout.FIRST}))
    (i32.store (i32.const ${PROBE_OUT + ProbeLayout.UPTIME_LENGTH})
      (call $slurp (i32.const 1024) (i32.const 11)
        (i32.const ${PROBE_OUT + ProbeLayout.UPTIME}) (i32.const ${ProbeLayout.UPTIME_CAPACITY})))
    (i32.store (i32.const ${PROBE_OUT + ProbeLayout.STAT_LENGTH})
      (call $slurp (i32.const 1040) (i32.const 14)
        (i32.const ${PROBE_OUT + ProbeLayout.STAT}) (i32.const ${ProbeLayout.STAT_CAPACITY})))
    (call $now (i32.const ${PROBE_OUT + ProbeLayout.LAST}))
    (call $writeAll (i32.const 1) (i32.const ${PROBE_OUT}) (i32.const ${ProbeLayout.BYTES}))))`

const CHILD_WAT = `(module ${IMPORTS}
  (memory (export "memory") 1)
  ${HELPERS}
  (func (export "_start")
    (call $now (i32.const ${RELAY_OUT + RelayLayout.CHILD_FIRST}))
    (i64.store (i32.const ${RELAY_OUT + RelayLayout.CHILD_DEADLINE})
      (i64.add (i64.load (i32.const ${RELAY_OUT + RelayLayout.CHILD_FIRST}))
        (i64.const ${CHILD_DEADLINE_NS})))
    (call $writeAll (i32.const 1) (i32.const ${RELAY_OUT + RelayLayout.CHILD_FIRST}) (i32.const 16))
    (call $readAll (i32.const 0) (i32.const ${RELAY_OUT + RelayLayout.CHILD_ECHO}) (i32.const 8))
    (call $now (i32.const ${RELAY_OUT + RelayLayout.CHILD_AFTER_PARENT}))
    (call $writeAll (i32.const 1) (i32.const ${RELAY_OUT + RelayLayout.CHILD_ECHO}) (i32.const 16))))`

function parentWat(): string {
  const request = JSON.stringify({
    executable: BOOT_CLOCK_CHILD,
    argv: [BOOT_CLOCK_CHILD],
    env: {},
    cwd: "/",
    job: -1,
    fds: [
      { child: 0, parent: TO_CHILD.read },
      { child: 1, parent: FROM_CHILD.write },
      { child: 2, parent: 2 },
    ],
  })
  return `(module ${IMPORTS}
  (import "runtime_proc" "pipe2" (func $pipe2 (param i32 i32) (result i32)))
  (import "runtime_proc" "spawn" (func $spawn (param i32 i32) (result i32)))
  (import "runtime_proc" "job_of" (func $job_of (param i32) (result i32)))
  (import "runtime_proc" "wait_job" (func $wait_job (param i32 i32 i32) (result i32)))
  (memory (export "memory") 1)
  (data (i32.const 1024) "${data(request)}")
  ${HELPERS}
  (func $pipeAt (param $read i32) (param $write i32) (param $code i32)
    (if (call $pipe2 (i32.const 64) (i32.const 0)) (then (call $exit (local.get $code))))
    (if (i32.ne (i32.load (i32.const 64)) (local.get $read)) (then (call $exit (local.get $code))))
    (if (i32.ne (i32.load (i32.const 68)) (local.get $write)) (then (call $exit (local.get $code)))))
  (func (export "_start")
    (local $pid i32)
    (call $pipeAt (i32.const ${FROM_CHILD.read}) (i32.const ${FROM_CHILD.write}) (i32.const 80))
    (call $pipeAt (i32.const ${TO_CHILD.read}) (i32.const ${TO_CHILD.write}) (i32.const 81))
    (call $sleep (i64.const ${PARENT_LEAD_NS}) (i32.const 0))
    (local.set $pid (call $spawn (i32.const 1024) (i32.const ${request.length})))
    (if (i32.le_s (local.get $pid) (i32.const 0)) (then (call $exit (i32.const 82))))
    (call $readAll (i32.const ${FROM_CHILD.read}) (i32.const ${RELAY_OUT + RelayLayout.CHILD_FIRST}) (i32.const 16))
    (call $now (i32.const ${RELAY_OUT + RelayLayout.PARENT_AFTER_CHILD}))
    (call $sleep (i64.load (i32.const ${RELAY_OUT + RelayLayout.CHILD_DEADLINE})) (i32.const 1))
    (call $now (i32.const ${RELAY_OUT + RelayLayout.PARENT_AT_DEADLINE}))
    (call $writeAll (i32.const ${TO_CHILD.write}) (i32.const ${RELAY_OUT + RelayLayout.PARENT_AT_DEADLINE}) (i32.const 8))
    (call $readAll (i32.const ${FROM_CHILD.read}) (i32.const ${RELAY_OUT + RelayLayout.CHILD_ECHO}) (i32.const 16))
    (loop $wait
      (br_if $wait (i32.eq
        (call $wait_job (call $job_of (local.get $pid)) (i32.const 0) (i32.const 512))
        (i32.const -27))))
    (if (i64.ne (i64.load (i32.const 512)) (i64.const 0)) (then (call $exit (i32.const 83))))
    (call $writeAll (i32.const 1) (i32.const ${RELAY_OUT}) (i32.const ${RelayLayout.BYTES}))))`
}

// Timer scratch: the POSIX timer id at 400, the new itimerspec at 512 and the current at 576.
const TIMER_ID = 400
const NEW_SPEC = 512
const CURRENT_SPEC = 576
const TIMERS_OUT = 1024
/** A `waffle_raw_itimerspec`: interval seconds and nanoseconds, then value seconds and nanoseconds. */
const SPEC_VALUE_SEC = 16
const SPEC_VALUE_NSEC = 24

/** Reads a timer's remaining time between two guest readings: `[before, remaining, after]`. */
function remainingBetween(
  query: string,
  before: number,
  remaining: number,
  after: number,
  code: number,
) {
  return `(call $now (i32.const ${TIMERS_OUT + before}))
    (if ${query} (then (call $exit (i32.const ${code}))))
    (call $now (i32.const ${TIMERS_OUT + after}))
    (i64.store (i32.const ${TIMERS_OUT + remaining}) (call $remaining))`
}

/** Sets `deadline` to this guest's reading plus the offset, as the new spec's absolute value. */
function deadlineAhead(deadline: number): string {
  return `(call $now (i32.const ${TIMERS_OUT + deadline}))
    (i64.store (i32.const ${TIMERS_OUT + deadline})
      (i64.add (i64.load (i32.const ${TIMERS_OUT + deadline})) (i64.const ${TIMER_OFFSET_NS})))
    (call $spec (i64.load (i32.const ${TIMERS_OUT + deadline})))`
}

// A late guest arms a CLOCK_MONOTONIC POSIX timer (served by ProcessOwner) and a timerfd (served
// by the filesystem kernel) at absolute deadlines, asks each owner how long is left, then waits
// for each to expire.
const TIMERS_WAT = `(module ${IMPORTS}
  (import "runtime_proc" "timer_create" (func $timer_create (param i32 i32 i32 i32 i32 i32) (result i32)))
  (import "runtime_proc" "timer_settime" (func $timer_settime (param i32 i32 i32 i32) (result i32)))
  (import "runtime_proc" "timer_gettime" (func $timer_gettime (param i32 i32) (result i32)))
  (import "runtime_proc" "timerfd_create" (func $timerfd_create (param i32 i32) (result i32)))
  (import "runtime_proc" "timerfd_settime" (func $timerfd_settime (param i32 i32 i32 i32) (result i32)))
  (import "runtime_proc" "timerfd_gettime" (func $timerfd_gettime (param i32 i32) (result i32)))
  (memory (export "memory") 1)
  ${HELPERS}
  (func $spec (param $value i64)
    (i64.store (i32.const ${NEW_SPEC}) (i64.const 0))
    (i64.store (i32.const ${NEW_SPEC + 8}) (i64.const 0))
    (i64.store (i32.const ${NEW_SPEC + SPEC_VALUE_SEC}) (i64.div_u (local.get $value) (i64.const ${NS_PER_SECOND})))
    (i64.store (i32.const ${NEW_SPEC + SPEC_VALUE_NSEC}) (i64.rem_u (local.get $value) (i64.const ${NS_PER_SECOND}))))
  (func $remaining (result i64)
    (i64.add
      (i64.mul (i64.load (i32.const ${CURRENT_SPEC + SPEC_VALUE_SEC})) (i64.const ${NS_PER_SECOND}))
      (i64.extend_i32_u (i32.load (i32.const ${CURRENT_SPEC + SPEC_VALUE_NSEC})))))
  (func (export "_start")
    (local $id i32)
    (local $fd i32)
    (if (call $timer_create (i32.const ${CLOCK_MONOTONIC}) (i32.const ${SIGEV_NONE}) (i32.const 0)
          (i32.const 0) (i32.const 0) (i32.const ${TIMER_ID}))
      (then (call $exit (i32.const 70))))
    (local.set $id (i32.load (i32.const ${TIMER_ID})))
    ${deadlineAhead(TimerLayout.POSIX_DEADLINE)}
    (if (call $timer_settime (local.get $id) (i32.const ${TIMER_ABSTIME}) (i32.const ${NEW_SPEC}) (i32.const 0))
      (then (call $exit (i32.const 71))))
    ${remainingBetween(`(call $timer_gettime (local.get $id) (i32.const ${CURRENT_SPEC}))`, TimerLayout.POSIX_BEFORE, TimerLayout.POSIX_REMAINING, TimerLayout.POSIX_AFTER, 72)}
    (local.set $fd (call $timerfd_create (i32.const ${CLOCK_MONOTONIC}) (i32.const 0)))
    (if (i32.lt_s (local.get $fd) (i32.const 0)) (then (call $exit (i32.const 73))))
    ${deadlineAhead(TimerLayout.TIMERFD_DEADLINE)}
    (if (call $timerfd_settime (local.get $fd) (i32.const ${TIMER_ABSTIME}) (i32.const ${NEW_SPEC}) (i32.const 0))
      (then (call $exit (i32.const 74))))
    ${remainingBetween(`(call $timerfd_gettime (local.get $fd) (i32.const ${CURRENT_SPEC}))`, TimerLayout.TIMERFD_BEFORE, TimerLayout.TIMERFD_REMAINING, TimerLayout.TIMERFD_AFTER, 75)}
    ;; A SIGEV_NONE timer has expired once ProcessOwner reports nothing left.
    (loop $untilExpired
      (if (call $timer_gettime (local.get $id) (i32.const ${CURRENT_SPEC})) (then (call $exit (i32.const 76))))
      (call $now (i32.const ${TIMERS_OUT + TimerLayout.POSIX_EXPIRED}))
      (if (i64.ne (call $remaining) (i64.const 0))
        (then (call $sleep (call $remaining) (i32.const 0)) (br $untilExpired))))
    (call $readAll (local.get $fd) (i32.const ${TIMERS_OUT + TimerLayout.TIMERFD_EXPIRATIONS}) (i32.const 8))
    (call $now (i32.const ${TIMERS_OUT + TimerLayout.TIMERFD_EXPIRED}))
    (call $writeAll (i32.const 1) (i32.const ${TIMERS_OUT}) (i32.const ${TimerLayout.BYTES}))))`

// Handshake words for the threaded guest, clear of the helpers' scratch and the output.
const THREAD_READY = 640
const MAIN_READY = 644
const THREAD_DONE = 648
const THREADS_OUT = 1024

// The main thread runs a while, reads the clock and starts a pthread. Each thread then records a
// reading, wakes the other through a futex word, and the other reads the clock after it wakes.
const THREADS_WAT = `(module ${IMPORTS}
  (import "wasi" "thread-spawn" (func $thread_spawn (param i32) (result i32)))
  (import "env" "memory" (memory 1 1 shared))
  ${HELPERS}
  (func $set (param $word i32)
    (i32.atomic.store (local.get $word) (i32.const 1))
    (drop (memory.atomic.notify (local.get $word) (i32.const 1))))
  (func $await (param $word i32)
    (block $done (loop $again
      (br_if $done (i32.atomic.load (local.get $word)))
      (drop (memory.atomic.wait32 (local.get $word) (i32.const 0) (i64.const -1)))
      (br $again))))
  (func (export "_start")
    (call $sleep (i64.const ${THREAD_LEAD_NS}) (i32.const 0))
    (call $now (i32.const ${THREADS_OUT + ThreadLayout.MAIN_BEFORE_SPAWN}))
    (if (i32.le_s (call $thread_spawn (i32.const 0)) (i32.const 0)) (then (call $exit (i32.const 84))))
    (call $await (i32.const ${THREAD_READY}))
    (call $now (i32.const ${THREADS_OUT + ThreadLayout.MAIN_AFTER_THREAD}))
    (call $set (i32.const ${MAIN_READY}))
    (call $await (i32.const ${THREAD_DONE}))
    (call $writeAll (i32.const 1) (i32.const ${THREADS_OUT}) (i32.const ${ThreadLayout.BYTES})))
  (func (export "wasi_thread_start") (param $tid i32) (param $arg i32)
    (call $now (i32.const ${THREADS_OUT + ThreadLayout.THREAD_FIRST}))
    (call $set (i32.const ${THREAD_READY}))
    (call $await (i32.const ${MAIN_READY}))
    (call $now (i32.const ${THREADS_OUT + ThreadLayout.THREAD_AFTER_MAIN}))
    (call $set (i32.const ${THREAD_DONE}))))`

const START_OUT = 512
// The memory is imported because WASI has no memory to write to while an exporter instantiates.
const START_WAT = `(module ${IMPORTS}
  (import "env" "memory" (memory 1 1 shared))
  ${HELPERS}
  (func $start (call $now (i32.const ${START_OUT + StartLayout.START_SECTION})))
  (start $start)
  (func (export "_start")
    (call $now (i32.const ${START_OUT + StartLayout.ENTRY}))
    (call $writeAll (i32.const 1) (i32.const ${START_OUT}) (i32.const ${StartLayout.BYTES}))))`

/** The guests by install path, compiled once. */
export async function compileBootClockGuests(): Promise<Map<string, Uint8Array<ArrayBuffer>>> {
  const compiler = await wabt()
  const sources: [string, string][] = [
    [BOOT_CLOCK_PROBE, PROBE_WAT],
    [BOOT_CLOCK_PARENT, parentWat()],
    [BOOT_CLOCK_CHILD, CHILD_WAT],
    [BOOT_CLOCK_TIMERS, TIMERS_WAT],
    [BOOT_CLOCK_THREADS, THREADS_WAT],
    [BOOT_CLOCK_START, START_WAT],
  ]
  return new Map(
    sources.map(([path, wat]) => {
      const module = compiler.parseWat(path, wat, { threads: true, bulk_memory: true })
      try {
        return [path, new Uint8Array(module.toBinary({}).buffer)]
      } finally {
        module.destroy()
      }
    }),
  )
}
