import { EBADF, EFAULT, EINTR, EINVAL, ENOENT, ESRCH, SUCCESS } from "../../core/control/errno.js"
import {
  DispatchFlags,
  RuntimeSigmaskFlags,
  RuntimeSignalMode,
} from "../../core/control/signal-restart.js"
import { RIGHT_FD_FILESTAT_GET, RIGHT_FD_READ } from "../../core/rights.js"
import { CLOCK_MONOTONIC } from "../../core/wasi/constants.js"
import { SignalMaskHow } from "../../proc/signals.js"
import { Signal } from "../../proc/types.js"
import { compileWat } from "./preview1-runtime.js"

// Guests that make SIGUSR1 pending and then make one call. `thread_kill` never runs a handler, and
// nothing between it and the next load is a function entry or a loop, where a checkpoint could run
// one, so the call's own return is the only place the handler can run before the guest looks.

export const CallThread = { MAIN: "main", SECONDARY: "secondary" } as const
export type CallThread = (typeof CallThread)[keyof typeof CallThread]

const USR1_BIT = 1n << BigInt(Signal.SIGUSR1 - 1)
const ROOT_FD = 3
const CLOSED_FD = 999
const UNKNOWN_JOB = 99_999
const UNKNOWN_FLAGS = 7
const POLL_JOB = 1
const UNKNOWN_HOW = 7
const FILE = "file"
const MISSING = "missing"
const PROBE_FILE = 1
const OPEN_RIGHTS = RIGHT_FD_READ | RIGHT_FD_FILESTAT_GET
const CASE_BYTES = 8
const JUMPED = -1

const Mem = {
  RUNS: 0,
  SET: 8,
  SIGINFO: 16,
  IOV: 48,
  WRITTEN: 56,
  DONE: 60,
  FD: 64,
  NEXT_FD: 68,
  FILE: 128,
  MISSING: 160,
  OUT: 512,
  RESULTS: 2048,
} as const

const at = (address: number) => `(i32.const ${address})`
const file = `(i32.const ${Mem.FILE}) (i32.const ${FILE.length})`
const missing = `(i32.const ${Mem.MISSING}) (i32.const ${MISSING.length})`
const open = (out: number) =>
  `(call $path_open (i32.const ${ROOT_FD}) (i32.const 0) ${file} (i32.const 0) (i64.const ${OPEN_RIGHTS}) (i64.const 0) (i32.const 0) ${at(out)})`

interface CallCase {
  readonly name: string
  readonly call: string
  /** What the call returns. Absent where any non-negative answer is right. */
  readonly result?: number
}

export const CALL_CASES: readonly CallCase[] = [
  {
    name: "path_filestat_get",
    call: `(call $path_filestat_get (i32.const ${ROOT_FD}) (i32.const 1) ${file} ${at(Mem.OUT)})`,
    result: SUCCESS,
  },
  {
    name: "path_filestat_get of a missing file",
    call: `(call $path_filestat_get (i32.const ${ROOT_FD}) (i32.const 1) ${missing} ${at(Mem.OUT)})`,
    result: ENOENT,
  },
  {
    name: "path_filestat_ext",
    call: `(call $path_filestat_ext (i32.const ${ROOT_FD}) (i32.const 1) ${file} ${at(Mem.OUT)} (i32.const 96))`,
    result: SUCCESS,
  },
  {
    name: "path_access",
    call: `(call $path_access (i32.const ${ROOT_FD}) ${file} (i32.const 0) (i32.const 0))`,
    result: SUCCESS,
  },
  {
    name: "path_statfs",
    call: `(call $path_statfs (i32.const ${ROOT_FD}) (i32.const 1) ${file} ${at(Mem.OUT)} (i32.const 88))`,
    result: SUCCESS,
  },
  {
    name: "path_probe",
    call: `(call $path_probe (i32.const ${ROOT_FD}) (i32.const ${Mem.FILE}) (i32.const ${FILE.length + 1}) (i32.const ${PROBE_FILE}) ${at(Mem.OUT)})`,
    result: SUCCESS,
  },
  { name: "path_open", call: open(Mem.FD), result: SUCCESS },
  {
    name: "fd_filestat_get",
    call: `(call $fd_filestat_get (i32.load ${at(Mem.FD)}) ${at(Mem.OUT)})`,
    result: SUCCESS,
  },
  { name: "fd_close", call: `(call $fd_close (i32.load ${at(Mem.FD)}))`, result: SUCCESS },
  {
    name: "fd_close of a closed descriptor",
    call: `(call $fd_close (i32.const ${CLOSED_FD}))`,
    result: EBADF,
  },
  {
    name: "clock_time_get",
    call: `(call $clock_time_get (i32.const ${CLOCK_MONOTONIC}) (i64.const 0) ${at(Mem.OUT)})`,
    result: SUCCESS,
  },
  { name: "getpid", call: "(call $getpid)" },
  { name: "getpgid", call: "(call $getpgid (i32.const 0))" },
  { name: "pipe", call: `(call $pipe ${at(Mem.OUT)})`, result: SUCCESS },
  { name: "dup", call: "(call $dup (i32.const 1))" },
  {
    name: "wait_job with unknown flags",
    call: `(call $wait_job (i32.const ${UNKNOWN_JOB}) (i32.const ${UNKNOWN_FLAGS}) ${at(Mem.OUT)})`,
    result: -EINVAL,
  },
  {
    name: "wait_job with a bad address",
    call: `(call $wait_job (i32.const ${UNKNOWN_JOB}) (i32.const ${POLL_JOB}) (i32.const -4))`,
    result: -EFAULT,
  },
  {
    name: "wait_job of an unknown job",
    call: `(call $wait_job (i32.const ${UNKNOWN_JOB}) (i32.const ${POLL_JOB}) ${at(Mem.OUT)})`,
    result: -ESRCH,
  },
  {
    name: "signal_mask that only reads",
    call: `(call $signal_mask (i32.const ${SignalMaskHow.BLOCK}) (i32.const 0) ${at(Mem.OUT)})`,
    result: SUCCESS,
  },
  {
    name: "signal_mask with an unknown change",
    call: `(call $signal_mask (i32.const ${UNKNOWN_HOW}) ${at(Mem.SET)} (i32.const 0))`,
    result: -EINVAL,
  },
  {
    name: "signal_mask with a bad address",
    call: `(call $signal_mask (i32.const ${SignalMaskHow.BLOCK}) (i32.const 0) (i32.const -4))`,
    result: -EFAULT,
  },
  { name: "signal_pending", call: `(call $signal_pending ${at(Mem.OUT)})`, result: SUCCESS },
]

/** One call's outcome: what it returned, and how often the handler had run by then. */
export interface CallOutcome {
  readonly name: string
  readonly result: number
  readonly runs: number
}

const MAIN_SELECTOR = "(i32.const 1)"
const pend = (selector: string) =>
  `(drop (call $thread_kill ${selector} (i32.const ${Signal.SIGUSR1})))`
const runs = `(i32.load ${at(Mem.RUNS)})`
/** A handler that is still due interrupts the write, so each call's own outcome gets out. */
const emit = (address: number, length: number) => `
  (i32.store ${at(Mem.IOV)} ${at(address)})
  (i32.store ${at(Mem.IOV + 4)} (i32.const ${length}))
  (loop $again
    (br_if $again (i32.eq (i32.const ${EINTR})
      (call $fd_write (i32.const 1) ${at(Mem.IOV)} (i32.const 1) ${at(Mem.WRITTEN)}))))`
const setUsr1Mask = (how: number) =>
  `(drop (call $signal_mask (i32.const ${how}) ${at(Mem.SET)} (i32.const 0)))`

interface GuestParts {
  readonly start: string
  readonly handler?: string
  readonly functions?: string
  readonly flags?: number
}

function guestWat({ start, handler = "", functions = "", flags = DispatchFlags.RAN }: GuestParts) {
  return `(module
    (import "wasi_snapshot_preview1" "path_filestat_get" (func $path_filestat_get (param i32 i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "path_open" (func $path_open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_filestat_get" (func $fd_filestat_get (param i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "clock_time_get" (func $clock_time_get (param i32 i64 i32) (result i32)))
    (import "runtime_fs" "path_filestat_ext" (func $path_filestat_ext (param i32 i32 i32 i32 i32 i32) (result i32)))
    (import "runtime_fs" "path_access" (func $path_access (param i32 i32 i32 i32 i32) (result i32)))
    (import "runtime_fs" "path_statfs" (func $path_statfs (param i32 i32 i32 i32 i32 i32) (result i32)))
    (import "runtime_fs" "path_probe" (func $path_probe (param i32 i32 i32 i32 i32) (result i32)))
    (import "runtime_proc" "getpid" (func $getpid (result i32)))
    (import "runtime_proc" "getpgid" (func $getpgid (param i32) (result i32)))
    (import "runtime_proc" "pipe" (func $pipe (param i32) (result i32)))
    (import "runtime_proc" "wait_job" (func $wait_job (param i32 i32 i32) (result i32)))
    (import "runtime_proc" "dup" (func $dup (param i32) (result i32)))
    (import "runtime_proc" "signal" (func $signal (param i32 i32) (result i32)))
    (import "runtime_proc" "signal_mask" (func $signal_mask (param i32 i32 i32) (result i32)))
    (import "runtime_proc" "signal_pending" (func $signal_pending (param i32) (result i32)))
    (import "runtime_proc" "claim_signal" (func $claim_signal (param i32) (result i32)))
    (import "runtime_proc" "thread_kill" (func $thread_kill (param i32 i32) (result i32)))
    (import "wasi" "thread-spawn" (func $thread_spawn (param i32) (result i32)))
    (import "env" "memory" (memory 2 512 shared))
    (tag $jump)
    (data (i32.const ${Mem.FILE}) "${FILE}\\00")
    (data (i32.const ${Mem.MISSING}) "${MISSING}\\00")
    (func (export "__waffle_signal_dispatch") (result i32)
      (if (i32.le_s (call $claim_signal ${at(Mem.SIGINFO)}) (i32.const 0))
        (then (return (i32.const ${DispatchFlags.NONE}))))
      (i32.store ${at(Mem.RUNS)} (i32.add ${runs} (i32.const 1)))
      ;; As libc does right before the handler itself.
      (drop (call $signal (i32.const 0) (i32.const ${RuntimeSignalMode.CRITICAL_EXIT})))
      ${handler}
      (i32.const ${flags}))
    ${functions || `(func (export "wasi_thread_start") (param i32 i32))`}
    (func (export "_start")
      (i64.store ${at(Mem.SET)} (i64.const ${USR1_BIT}))
      (drop (call $signal (i32.const ${Signal.SIGUSR1}) (i32.const ${RuntimeSignalMode.HANDLE})))
      (drop (call $signal (i32.const ${Signal.SIGUSR2}) (i32.const ${RuntimeSignalMode.HANDLE})))
      ${start}))`
}

/** Makes `call` with SIGUSR1 pending on this thread, and stores its result and the runs. */
function recordedCall(call: string, selector: string, index: number): string {
  const slot = Mem.RESULTS + index * CASE_BYTES
  return `
    (i32.store ${at(Mem.RUNS)} (i32.const 0))
    ${pend(selector)}
    (i32.store ${at(slot)} ${call})
    (i32.store ${at(slot + 4)} ${runs})`
}

const recordedCases = (selector: string) =>
  CALL_CASES.map(({ call }, index) => recordedCall(call, selector, index)).join("")

function casesWat(thread: CallThread): string {
  const results = emit(Mem.RESULTS, CALL_CASES.length * CASE_BYTES)
  if (thread === CallThread.MAIN) return guestWat({ start: recordedCases(MAIN_SELECTOR) + results })
  return guestWat({
    functions: `(func (export "wasi_thread_start") (param $tid i32) (param i32)
      ${recordedCases("(local.get $tid)")}
      (i32.atomic.store ${at(Mem.DONE)} (i32.const 1))
      (drop (memory.atomic.notify ${at(Mem.DONE)} (i32.const 1))))`,
    start: `
      (drop (call $thread_spawn (i32.const 0)))
      (block $done (loop $wait
        (br_if $done (i32.atomic.load ${at(Mem.DONE)}))
        (drop (memory.atomic.wait32 ${at(Mem.DONE)} (i32.const 0) (i64.const -1)))
        (br $wait)))
      ${results}`,
  })
}

export const compileCallCases = (thread: CallThread) =>
  compileWat(`signal-return-${thread}.wat`, casesWat(thread))

export function decodeCallCases(bytes: Uint8Array): readonly CallOutcome[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return CALL_CASES.map(({ name }, index) => ({
    name,
    result: view.getInt32(index * CASE_BYTES, true),
    runs: view.getInt32(index * CASE_BYTES + 4, true),
  }))
}

const store = (index: number, value: string) =>
  `(i32.store ${at(Mem.RESULTS + index * Int32Array.BYTES_PER_ELEMENT)} ${value})`
const stat = CALL_CASES[0]!.call

/** A blocked signal waits for its unblocking: the runs after the call, then after that. */
export const compileBlockedCall = () =>
  compileWat(
    "signal-return-blocked.wat",
    guestWat({
      start: `
        ${setUsr1Mask(SignalMaskHow.BLOCK)}
        ${pend(MAIN_SELECTOR)}
        ${store(0, stat)}
        ${store(1, runs)}
        ${setUsr1Mask(SignalMaskHow.UNBLOCK)}
        ${store(2, runs)}
        ${emit(Mem.RESULTS, 12)}`,
    }),
  )

/** A mask read under `NO_DISPATCH`, which libc's dispatch makes: the runs after it, then later. */
export const compileQuietMaskRead = () =>
  compileWat(
    "signal-return-quiet.wat",
    guestWat({
      start: `
        ${pend(MAIN_SELECTOR)}
        ${store(0, `(call $signal_mask (i32.const ${SignalMaskHow.BLOCK | RuntimeSigmaskFlags.NO_DISPATCH}) (i32.const 0) ${at(Mem.OUT)})`)}
        ${store(1, runs)}
        (drop ${stat})
        ${store(2, runs)}
        ${emit(Mem.RESULTS, 12)}`,
    }),
  )

/** The SIGUSR1 handler makes SIGUSR2 pending and calls stat: the runs after that inner stat. */
export const compileCallInHandler = () =>
  compileWat(
    "signal-return-nested.wat",
    guestWat({
      handler: `(if (i32.eq ${runs} (i32.const 1)) (then
        (drop (call $thread_kill ${MAIN_SELECTOR} (i32.const ${Signal.SIGUSR2})))
        ${store(0, stat)}
        ${store(1, runs)}))`,
      start: `
        ${pend(MAIN_SELECTOR)}
        ${store(2, stat)}
        ${store(3, runs)}
        ${emit(Mem.RESULTS, 16)}`,
    }),
  )

/**
 * Opens a file with SIGUSR1 pending, then a second one: the first open's result, the runs after it,
 * how far apart the two descriptors are, and what closing the first returns.
 */
function openWat(first: string, parts: Pick<GuestParts, "handler" | "flags">): string {
  return guestWat({
    ...parts,
    start: `
      ${pend(MAIN_SELECTOR)}
      ${store(0, first)}
      ${store(1, runs)}
      (drop ${open(Mem.NEXT_FD)})
      ${store(2, `(i32.sub (i32.load ${at(Mem.NEXT_FD)}) (i32.load ${at(Mem.FD)}))`)}
      ${store(3, `(call $fd_close (i32.load ${at(Mem.FD)}))`)}
      ${emit(Mem.RESULTS, 16)}`,
  })
}

export const compileRestartingOpen = () =>
  compileWat(
    "signal-return-restart.wat",
    openWat(open(Mem.FD), { flags: DispatchFlags.RAN | DispatchFlags.SA_RESTART }),
  )

const jumpable = `(block $out (result i32)
  (block $jumped (br $out (try_table (result i32) (catch $jump $jumped) ${open(Mem.FD)})))
  (i32.const ${JUMPED}))`

/** The handler jumps out of the open, as `siglongjmp` does. */
export const compileJumpedOpen = () =>
  compileWat(
    "signal-return-jump.wat",
    openWat(jumpable, {
      handler: `(if (i32.eq ${runs} (i32.const 1)) (then (throw $jump)))`,
    }),
  )

export const JUMPED_RESULT = JUMPED
