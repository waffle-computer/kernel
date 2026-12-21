import { EAGAIN } from "../../core/control/errno.js"
import { FDFLAG_NONBLOCK } from "../../core/fd-flags.js"
import { DispatchFlags, RuntimeSignalMode } from "../../core/control/signal-restart.js"
import { ROOT_FD } from "./sibling-guests.js"
import { compileWat } from "./preview1-runtime.js"
import {
  CAUGHT,
  CHILD,
  DEPTH,
  INSIDE,
  IS_CHILD,
  LEAF,
  SweepCall,
  type SweepSources,
} from "./stack-overflow-sweep-layout.js"
import { Signal, WaitIdOptions, WaitIdType } from "../../proc/types.js"

// Guests for the stack overflow sweep. A child goes down the stack in large frames and makes one
// call per frame, so its overflow lands inside that call. `offset` small frames come first, which
// moves the place inside the call where the stack ends. Its parent shares a pipe with it, waits for
// it, and checks that it can go on as after any other child. The parent first starts a probe child
// that writes a byte per frame. Its count says how deep a child gets, so the others make their
// calls only near the end.

const ARGV = 128
const ARGUMENTS = 160
/** `argv[1]` follows the program's own name and its terminator. */
const ARGUMENT_AT = ARGUMENTS + CHILD.length + 1
/** `argv[1]` is two numbers of this many digits: the offset, then the first frame that calls. */
const DIGITS = 5
/** The first calling frame of a child that only counts its frames. */
const PROBE = 99_999
/**
 * Children make calls in the last part of the probe's frames: a sixteenth normally, a twentieth for
 * browser slow calls (wide enough for WebKit JSC's ~19-frame late probe tier-up while keeping
 * total WebKit spawns bounded), or a thirty-second for Bun slow calls (12 sweep children).
 */
const CALLING_SHARE = 16
const BROWSER_SLOW_CALLING_SHARE = 20
const BUN_SLOW_CALLING_SHARE = 32
/** A slow call also gets larger frames, so a child makes fewer of them. */
const SLOW_LOCALS = 512
/**
 * A child then goes on without calls. An engine that optimises it halfway down makes its frames
 * smaller, and it would make hundreds of slow calls more. Keep this comfortably above
 * `probe / BROWSER_SLOW_CALLING_SHARE` (~30 on WebKit) while capping OMG tier-up spawns.
 */
const MOST_SLOW_CALLS = 48
const IOVEC = 256
const COUNT = 264
const BYTE = 268
const OPENED = 272
const PIPE = 280
const WAIT = 320
const REPORT = 352
const NEVER = 360
const REQUEST = 1024
const PATH = 2048
const PATH_TEXT = "shared"
const DIGIT_ZERO = "0".charCodeAt(0)
const READ_END = 4
const WRITE_END = 5
const BUFFER = 4096
const BUFFER_BYTES = 512
/** Where `waitid` writes how the child ended. */
const WaitRecord = { CODE: 4, STATUS: 8 } as const
const O_CREAT = 1
/** Every right `path_open` can need here: read and write. */
const FILE_RIGHTS = (1n << 1n) | (1n << 6n)
const FUTEX_NS = 1000
/** Where a handler claims its signals, clear of the words above. */
const SIGNALS = 512
/**
 * How many 8-byte locals each frame of a child has. Small frames end more often inside the call and
 * not between two. Large ones keep a child to a few hundred frames, and so to few writes: Bun 1.4.4
 * can crash once its Workers have written tens of thousands of times.
 */
export const FrameLocals = { BROWSER: 256, BUN: 1024 } as const
export type FrameLocals = (typeof FrameLocals)[keyof typeof FrameLocals]

const imports = `
  (import "wasi_snapshot_preview1" "args_get" (func $args_get (param i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_fdstat_set_flags" (func $set_flags (param i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
  (import "wasi_snapshot_preview1" "path_open" (func $path_open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
  (import "runtime_proc" "pipe" (func $pipe (param i32) (result i32)))
  (import "runtime_proc" "spawn" (func $spawn (param i32 i32) (result i32)))
  (import "runtime_proc" "waitid" (func $waitid (param i32 i32 i32 i32) (result i32)))
  (import "runtime_proc" "signal" (func $signal (param i32 i32) (result i32)))
  (import "runtime_proc" "claim_signal" (func $claim_signal (param i32) (result i32)))
  (import "wasi" "thread-spawn" (func $thread_spawn (param i32) (result i32)))
  (import "env" "memory" (memory 1 1 shared))`

const word = (address: number) => `(i32.load (i32.const ${address}))`
const keep = (address: number, value: string) => `(i32.store (i32.const ${address}) ${value})`
const requireZero = (call: string) => `(if ${call} (then unreachable))`
const text = (address: number, value: string) =>
  Array.from(
    new TextEncoder().encode(value),
    (byte, index) => `(i32.store8 (i32.const ${address + index}) (i32.const ${byte}))`,
  ).join("\n")
const transfer = (call: string, fd: number, at = BYTE, length = 1) =>
  `(call $${call} (i32.const ${fd}) (call $iovec (i32.const ${at}) (i32.const ${length})) (i32.const 1) (i32.const ${COUNT}))`
const openFile = `
  ${requireZero(`(call $path_open (i32.const ${ROOT_FD}) (i32.const 0) (i32.const ${PATH}) (i32.const ${PATH_TEXT.length})
    (i32.const ${O_CREAT}) (i64.const ${FILE_RIGHTS}) (i64.const 0) (i32.const 0) (i32.const ${OPENED}))`)}
  ${requireZero(`(call $fd_write ${word(OPENED)} (call $iovec (i32.const ${BYTE}) (i32.const 1)) (i32.const 1) (i32.const ${COUNT}))`)}
  ${requireZero(`(call $fd_close ${word(OPENED)})`)}`
const request = (executable: string, argv: string[], fds: { child: number; parent: number }[]) =>
  JSON.stringify({ executable, argv, env: {}, cwd: "/", job: -1, fds })
const spawned = (json: string) => `(call $spawn (i32.const ${REQUEST}) (i32.const ${json.length}))`
const reap = (pid: string) =>
  requireZero(
    `(call $waitid (i32.const ${WaitIdType.P_PID}) ${pid} (i32.const ${WaitIdOptions.WEXITED}) (i32.const ${WAIT}))`,
  )
const helpers = `
  (func $iovec (param $at i32) (param $length i32) (result i32)
    (i32.store (i32.const ${IOVEC}) (local.get $at))
    (i32.store (i32.const ${IOVEC + 4}) (local.get $length))
    (i32.const ${IOVEC}))
  (func (export "wasi_thread_start") (param i32 i32))`

const leafRequest = request(LEAF, [LEAF], [])
interface SweptCall {
  readonly body: string
  readonly setup?: string
  readonly dispatch?: string
  readonly slow?: boolean
}
const calls: Record<SweepCall, SweptCall> = {
  [SweepCall.PIPE_WRITE]: { body: requireZero(transfer("fd_write", 1)) },
  [SweepCall.SHARED_PIPE_WRITE]: {
    // Its parent reads only after the child ended, so a full pipe must not block the child.
    body: `(drop ${transfer("fd_write", 1)})`,
    setup: requireZero(`(call $set_flags (i32.const 1) (i32.const ${FDFLAG_NONBLOCK}))`),
  },
  [SweepCall.PIPE_READ]: { body: requireZero(transfer("fd_read", 0)) },
  [SweepCall.FILE]: { body: openFile, setup: text(PATH, PATH_TEXT) },
  [SweepCall.SPAWN]: {
    body: `(local.set $pid ${spawned(leafRequest)})
      (if (i32.le_s (local.get $pid) (i32.const 0)) (then unreachable))
      ${reap("(local.get $pid)")}`,
    setup: text(REQUEST, leafRequest),
    slow: true,
  },
  [SweepCall.FUTEX]: {
    body: `(drop (memory.atomic.wait32 (i32.const ${NEVER}) (i32.const 0) (i64.const ${FUTEX_NS})))`,
  },
  [SweepCall.SIGNAL]: {
    body: `(drop (call $signal (i32.const ${Signal.SIGUSR1}) (i32.const ${RuntimeSignalMode.RAISE})))`,
    setup: requireZero(
      `(call $signal (i32.const ${Signal.SIGUSR1}) (i32.const ${RuntimeSignalMode.HANDLE}))`,
    ),
    dispatch: `(drop (call $claim_signal (i32.const ${SIGNALS})))`,
  },
}

/** Goes down the stack until it ends, making `call` in every frame. */
function childWat(
  { body, setup = "", dispatch, slow }: SweptCall,
  fastLocals: FrameLocals,
): string {
  const locals = slow ? Math.max(fastLocals, SLOW_LOCALS) : fastLocals
  const started = `(i32.ge_u ${word(DEPTH)} (global.get $first))`
  const mayCall = `(i32.lt_u (i32.sub ${word(DEPTH)} (global.get $first)) (i32.const ${MOST_SLOW_CALLS}))`
  const calling = slow ? `(i32.and ${started} ${mayCall})` : started
  const names = Array.from({ length: locals }, (_, index) => `$l${index}`)
  const handler =
    dispatch === undefined
      ? ""
      : `(func (export "__waffle_signal_dispatch") (result i32) ${dispatch} (i32.const ${DispatchFlags.RAN}))`
  return `(module ${imports} ${helpers} ${handler}
    (global $first (mut i32) (i32.const 0))
    (func $call (local $pid i32) ${body})
    (func $count ${requireZero(transfer("fd_write", 1))})
    (func $number (param $at i32) (result i32) (local $value i32) (local $end i32)
      (local.set $end (i32.add (local.get $at) (i32.const ${DIGITS})))
      (loop $digit
        (local.set $value (i32.add (i32.mul (local.get $value) (i32.const 10))
          (i32.sub (i32.load8_u (local.get $at)) (i32.const ${DIGIT_ZERO}))))
        (local.set $at (i32.add (local.get $at) (i32.const 1)))
        (br_if $digit (i32.lt_u (local.get $at) (local.get $end))))
      (local.get $value))
    (func $down ${names.map((name) => `(local ${name} i64)`).join(" ")}
      ${names.map((name) => `(local.set ${name} (i64.load (i32.const ${BYTE - 4})))`).join(" ")}
      ${keep(DEPTH, `(i32.add ${word(DEPTH)} (i32.const 1))`)}
      (if (i32.eq (global.get $first) (i32.const ${PROBE})) (then (call $count)))
      (if ${calling} (then
        ${keep(INSIDE, "(i32.const 1)")}
        (block $done
          (block $caught (try_table (catch_all $caught) (call $call)) (br $done))
          ${keep(CAUGHT, "(i32.const 1)")})
        ${keep(INSIDE, "(i32.const 0)")}))
      (call $down)
      ${names.map((name) => `(i64.store (i32.const ${BUFFER}) (local.get ${name}))`).join(" ")})
    (func $offset (param $frames i32)
      (if (local.get $frames)
        (then (call $offset (i32.sub (local.get $frames) (i32.const 1))))
        (else (call $down)))
      ${keep(BUFFER, "(local.get $frames)")})
    (func (export "_start")
      ${keep(IS_CHILD, "(i32.const 1)")}
      ${requireZero(`(call $args_get (i32.const ${ARGV}) (i32.const ${ARGUMENTS}))`)}
      (global.set $first (call $number (i32.const ${ARGUMENT_AT + DIGITS})))
      (if (i32.ne (global.get $first) (i32.const ${PROBE})) (then ${setup}))
      (call $offset (call $number (i32.const ${ARGUMENT_AT})))))`
}

const closeEnd = (fd: number) => requireZero(`(call $fd_close (i32.const ${fd}))`)
/** Read until end of file: every copy of the write end is closed. */
const drain = `(loop $more
  ${requireZero(transfer("fd_read", READ_END, BUFFER, BUFFER_BYTES))}
  (br_if $more ${word(COUNT)}))`

const probed = [{ child: 1, parent: WRITE_END }]

/** What the parent gives the child of its pipe, and does before and after it waits for the child. */
interface Sharing {
  readonly fds: { child: number; parent: number }[]
  readonly before: string
  readonly after: string
}
const unshared: Sharing = {
  fds: [],
  before: "",
  after: closeEnd(WRITE_END).concat(drain, closeEnd(READ_END)),
}
const sharing: Partial<Record<SweepCall, Sharing>> = {
  [SweepCall.PIPE_WRITE]: {
    fds: [{ child: 1, parent: WRITE_END }],
    before: closeEnd(WRITE_END).concat(drain),
    after: closeEnd(READ_END),
  },
  [SweepCall.SHARED_PIPE_WRITE]: {
    fds: [{ child: 1, parent: WRITE_END }],
    before: "",
    // The parent's own write end still works once there is room, and its close is the last one.
    after: `(loop $full
      (local.set $errno ${transfer("fd_write", WRITE_END)})
      (if (i32.eq (local.get $errno) (i32.const ${EAGAIN})) (then
        ${requireZero(transfer("fd_read", READ_END, BUFFER, BUFFER_BYTES))}
        (br $full)))
      ${requireZero("(local.get $errno)")})`.concat(closeEnd(WRITE_END), drain, closeEnd(READ_END)),
  },
  [SweepCall.PIPE_READ]: {
    fds: [{ child: 0, parent: READ_END }],
    // Write until the child's end of the pipe is gone.
    before: closeEnd(READ_END).concat(
      `(loop $more (br_if $more (i32.eqz ${transfer("fd_write", WRITE_END)})))`,
    ),
    after: closeEnd(WRITE_END),
  },
  [SweepCall.FILE]: { ...unshared, after: unshared.after.concat(openFile) },
}

function callingShareFor(slow: boolean | undefined, locals: FrameLocals): number {
  if (!slow) return CALLING_SHARE
  if (locals === FrameLocals.BUN) return BUN_SLOW_CALLING_SHARE
  return BROWSER_SLOW_CALLING_SHARE
}

/** Runs the child once per offset, and reports each child's wait status as two bytes. */
function parentWat(call: SweepCall, offsets: SweepOffsets, locals: FrameLocals): string {
  const { fds, before, after } = sharing[call] ?? unshared
  const callingShare = callingShareFor(calls[call].slow, locals)
  const none = "0".repeat(DIGITS)
  const json = request(CHILD, [CHILD, none.concat(none)], fds)
  const argumentAt = REQUEST + json.indexOf(none)
  const probe = request(CHILD, [CHILD, none.concat(String(PROBE))], probed)
  const storeNumber = (at: number, local: string) =>
    Array.from(
      { length: DIGITS },
      (_, index) => `(i32.store8 (i32.const ${at + DIGITS - 1 - index})
        (i32.add (i32.const ${DIGIT_ZERO})
          (i32.rem_u (i32.div_u (local.get ${local}) (i32.const ${10 ** index})) (i32.const 10))))`,
    ).join("\n")
  return `(module ${imports} ${helpers}
    (func (export "_start") (local $offset i32) (local $pid i32) (local $first i32) (local $errno i32)
      ${text(REQUEST, probe)}
      ${requireZero(`(call $pipe (i32.const ${PIPE}))`)}
      (local.set $pid ${spawned(probe)})
      (if (i32.le_s (local.get $pid) (i32.const 0)) (then unreachable))
      ${closeEnd(WRITE_END)}
      (loop $more
        ${requireZero(transfer("fd_read", READ_END, BUFFER, BUFFER_BYTES))}
        (local.set $first (i32.add (local.get $first) ${word(COUNT)}))
        (br_if $more ${word(COUNT)}))
      ${closeEnd(READ_END)}
      ${reap("(local.get $pid)")}
      (local.set $first (i32.sub (local.get $first)
        (i32.div_u (local.get $first) (i32.const ${callingShare}))))
      ${text(REQUEST, json)}
      ${storeNumber(argumentAt + DIGITS, "$first")}
      ${text(PATH, PATH_TEXT)}
      (drop (call $signal (i32.const ${Signal.SIGPIPE}) (i32.const ${RuntimeSignalMode.IGNORE})))
      (local.set $offset (i32.const ${offsets.first}))
      (loop $next
        ${storeNumber(argumentAt, "$offset")}
        ${requireZero(`(call $pipe (i32.const ${PIPE}))`)}
        (if (i32.ne ${word(PIPE)} (i32.const ${READ_END})) (then unreachable))
        (if (i32.ne ${word(PIPE + 4)} (i32.const ${WRITE_END})) (then unreachable))
        (local.set $pid ${spawned(json)})
        (if (i32.le_s (local.get $pid) (i32.const 0)) (then unreachable))
        ${before}
        ${reap("(local.get $pid)")}
        ${after}
        (i32.store8 (i32.const ${REPORT}) ${word(WAIT + WaitRecord.STATUS)})
        (i32.store8 (i32.const ${REPORT + 1}) ${word(WAIT + WaitRecord.CODE)})
        ${requireZero(transfer("fd_write", 1, REPORT, 2))}
        (local.set $offset (i32.add (local.get $offset) (i32.const ${offsets.step})))
        (br_if $next (i32.lt_u (local.get $offset) (i32.const ${offsets.first + offsets.step * offsets.count}))))))`
}

/** Together they move the end of the stack through one large frame in browsers (`FrameLocals.BROWSER`). */
export const SWEEP_OFFSETS = { first: 0, step: 23, count: 6 } as const
/**
 * With `FrameLocals.BUN` (4x larger frames to keep write counts low), one large frame spans ~31
 * BBQ `$offset` frames while `futex wait` and `spawn and wait` consume only ~4-5 `$offset` frames
 * of host stack. `SWEEP_OFFSETS` leaves 7-8 frame blind spots modulo ~31, so steady-state BBQ can
 * miss the window entirely. Starting at `first: 20` warms `$offset` into BBQ on the first child,
 * and `step: 3` across 12 children covers a full steady-state frame below the window width without
 * triggering OMG tier-up of `$down`.
 */
export const BUN_SWEEP_OFFSETS = { first: 20, step: 3, count: 12 } as const

export interface SweepOffsets {
  readonly first: number
  readonly step: number
  readonly count: number
}

export async function sweepSources(
  call: SweepCall,
  offsets: SweepOffsets,
  locals: FrameLocals,
): Promise<SweepSources> {
  const [parent, child, leaf] = await Promise.all([
    compileWat("sweep-parent", parentWat(call, offsets, locals)),
    compileWat("sweep-child", childWat(calls[call], locals)),
    compileWat("sweep-leaf", `(module (memory (export "memory") 1) (func (export "_start")))`),
  ])
  return { parent, child, leaf }
}
