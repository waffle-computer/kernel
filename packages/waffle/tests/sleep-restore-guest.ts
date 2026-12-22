import { InterruptProfile } from "../core/interrupt-profile.js"
import { EAGAIN, EINVAL } from "../core/control/errno.js"
import { SLEEP_YIELD_RC } from "../core/control/sleep.js"
import { F_SETLK, F_WRLCK, LOCK_EX, LOCK_NB, LOCK_WHENCE_SET } from "../core/wasi/lock-commands.js"
import { ContinuationAbi as abi } from "../interrupt/continuation-abi.js"
import { loadWafflify } from "../interrupt/wafflify-prepare.js"
import { TtyIoctl, TtyOpenFlag } from "../proc/tty/table.js"
import { execRequest } from "./fixtures/exec-noop-guests.js"
import { compileWat } from "./fixtures/preview1-runtime.js"
import { SLEEP_ARENA } from "./sleep-worker-fixture.js"

/** One line per request. The guest sleeps before each, so every reply is a restored image's first use. */
export const Ask = {
  /** Append through the duplicate, then report the original descriptor's offset. */
  FILE: "f",
  /** Close the duplicate file descriptor. */
  FILE_CLOSE: "k",
  POLL: "p",
  WRITE: "w",
  READ: "r",
  WINDOW: "i",
  /** Close the duplicate slave, then the last one. */
  CLOSE_COPY: "d",
  CLOSE_LAST: "x",
  OPEN_PTY: "o",
  /** Run another program in this process. It inherits every descriptor. */
  EXEC: "e",
  QUIT: "q",
} as const
export type Ask = (typeof Ask)[keyof typeof Ask]

export const READY = "s"
export const WINDOW = { rows: 33, cols: 77 } as const

const SCRATCH = 70_000
const PATH = "tmp/restore-lock"
const RIGHTS = 0x66
const FILE_TYPE = `(import "wasi_snapshot_preview1" "path_open"
    (func $path_open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
  (import "runtime_fs" "fd_flock" (func $flock (param i32 i32) (result i32)))
  (import "runtime_fs" "fd_lock" (func $lock (param i32 i32 i32 i32 i64 i64 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))`
const at = (offset: number) => `(i32.const ${SCRATCH + offset})`
const pathData = `(data ${at(0)} "${PATH}")`
const openFile = `(call $path_open (i32.const 3) (i32.const 0) ${at(0)} (i32.const ${PATH.length})
    (i32.const 1) (i64.const ${RIGHTS}) (i64.const 0) (i32.const 0) ${at(64)})`
const lockFile = `(call $flock (local.get $fd) (i32.const ${LOCK_EX | LOCK_NB}))`
const lockRange = `(call $lock (local.get $fd) (i32.const ${F_SETLK}) (i32.const ${F_WRLCK})
    (i32.const ${LOCK_WHENCE_SET}) (i64.const 0) (i64.const 16) (i32.const 0))`

export const Held = { NONE: 0, FLOCK: 1, RANGE: 2, BOTH: 3 } as const

/** Exits with the `Held` locks another process still owns. */
export function lockPeer(): Promise<Uint8Array<ArrayBuffer>> {
  const busy = (call: string, bit: number) =>
    `(if (i32.eq ${call} (i32.const ${EAGAIN})) (then
      (local.set $held (i32.or (local.get $held) (i32.const ${bit})))))`
  return compileWat(
    "lock-peer.wat",
    `(module ${FILE_TYPE}
      (memory (export "memory") 2 2)
      ${pathData}
      (func (export "_start") (local $fd i32) (local $held i32)
        (if ${openFile} (then unreachable))
        (local.set $fd (i32.load ${at(64)}))
        ${busy(lockFile, Held.FLOCK)}
        ${busy(lockRange, Held.RANGE)}
        (call $exit (local.get $held))))`,
  )
}

const closedPipe = `(call $must (call $pipe ${at(64)}))
        (call $must (call $fd_close (i32.load ${at(64)})))
        (call $must (call $fd_close (i32.load ${at(68)})))`

const answer = (ask: Ask, value: string) =>
  `(if (i32.eq (local.get $ask) (i32.const ${ask.charCodeAt(0)}))
    (then (call $say (local.get $ask) ${value}) (return)))`

export interface GuestOptions {
  /** Import a socket call, so that the image gets a socket lane. */
  readonly sockets?: boolean
  /** Leave the rewind copy out of the main module, so that a cold sleep needs its companion. */
  readonly companion?: boolean
  /** Open a pipe during setup and close both ends, which leaves its finished buffers in the grant. */
  readonly pipe?: boolean
  /** The program that `Ask.EXEC` runs. */
  readonly exec?: string
}

/**
 * An idle terminal program that owns an flock, a POSIX range, a duplicated file description and a
 * second PTY with a duplicated slave.
 */
export async function restoreGuest({ sockets, companion, pipe, exec }: GuestOptions = {}) {
  const request = exec === undefined ? undefined : execRequest(exec)
  const bytes = await compileWat(
    "restore-guest.wat",
    `(module
      (import "wafflify" "suspend" (func $suspend (param i32 i32) (result i32)))
      (import "runtime_proc" "sleep_read" (func $sleep_read (param i32 i32 i32 i32) (result i32)))
      (import "runtime_proc" "sleep_reserve" (func $reserve (param i32 i32) (result i32)))
      (import "runtime_proc" "sleep_resume" (func $resume (result i32)))
      (import "runtime_proc" "pipe" (func $pipe (param i32) (result i32)))
      (import "runtime_proc" "dup" (func $dup (param i32) (result i32)))
      (import "runtime_proc" "tty_openpt" (func $openpt (param i32 i32) (result i32)))
      (import "runtime_proc" "tty_open_peer" (func $open_peer (param i32 i32 i32) (result i32)))
      (import "runtime_proc" "tty_ioctl" (func $ioctl (param i32 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "fd_tell" (func $fd_tell (param i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
      (import "wasi_snapshot_preview1" "poll_oneoff" (func $poll (param i32 i32 i32 i32) (result i32)))
      ${FILE_TYPE}
      ${request ? '(import "runtime_proc" "exec" (func $exec (param i32 i32) (result i32)))' : ""}
      ${sockets ? '(import "runtime_net" "socket" (func (param i32 i32 i32 i32) (result i32)))' : ""}
      (memory (export "memory") 3 4)
      (global $ref funcref (ref.null func))
      (global $file (mut i32) (i32.const 0))
      (global $alias (mut i32) (i32.const 0))
      (global $master (mut i32) (i32.const 0))
      (global $slave (mut i32) (i32.const 0))
      (global $copy (mut i32) (i32.const 0))
      ;; The request iovec, its count, then the line.
      (data (i32.const 256) "\\00\\02\\00\\00\\07\\00\\00\\00")
      ${pathData}
      ${request ? `(data ${at(1024)} "${request.replaceAll('"', "\\22")}")` : ""}
      ;; A failed step names its errno in the exit code.
      (func $must (param $rc i32)
        (if (local.get $rc) (then (call $exit (i32.add (local.get $rc) (i32.const 100))))))
      (func $fd (param $rc i32) (result i32)
        (if (i32.lt_s (local.get $rc) (i32.const 0)) (then unreachable))
        (local.get $rc))
      (func $iov (param $ptr i32) (param $len i32)
        (i32.store ${at(128)} (local.get $ptr))
        (i32.store ${at(132)} (local.get $len)))
      (func $say (param $ask i32) (param $value i32) (local $i i32) (local $digit i32)
        (i32.store8 ${at(256)} (local.get $ask))
        (i32.store8 ${at(257)} (i32.const 61))
        (loop $next
          (local.set $digit (i32.and (i32.const 15)
            (i32.shr_u (local.get $value) (i32.sub (i32.const 28) (i32.shl (local.get $i) (i32.const 2))))))
          (i32.store8 (i32.add ${at(258)} (local.get $i))
            (i32.add (local.get $digit)
              (select (i32.const 87) (i32.const 48) (i32.gt_u (local.get $digit) (i32.const 9)))))
          (local.set $i (i32.add (local.get $i) (i32.const 1)))
          (br_if $next (i32.lt_u (local.get $i) (i32.const 8))))
        (i32.store8 ${at(266)} (i32.const 59))
        (call $iov ${at(256)} (i32.const 11))
        (call $must (call $fd_write (i32.const 1) ${at(128)} (i32.const 1) ${at(136)})))
      (func $setup (local $fd i32)
        (call $must ${openFile})
        (local.set $fd (i32.load ${at(64)}))
        (global.set $file (local.get $fd))
        (call $must ${lockFile})
        (call $must ${lockRange})
        (global.set $alias (call $fd (call $dup (global.get $file))))
        (call $must (call $openpt (i32.const ${TtyOpenFlag.NOCTTY}) ${at(64)}))
        (global.set $master (i32.load ${at(64)}))
        (i32.store ${at(192)} (i32.const 0))
        (call $must (call $ioctl (global.get $master) (i32.const ${TtyIoctl.TIOCSPTLCK}) ${at(192)}))
        (call $must (call $open_peer (global.get $master) (i32.const ${TtyOpenFlag.NOCTTY}) ${at(64)}))
        (global.set $slave (i32.load ${at(64)}))
        (global.set $copy (call $fd (call $dup (global.get $slave))))
        (i64.store ${at(192)} (i64.const ${WINDOW.rows + WINDOW.cols * 0x1_0000}))
        (call $must (call $ioctl (global.get $slave) (i32.const ${TtyIoctl.TIOCSWINSZ}) ${at(192)}))
        ${pipe ? closedPipe : ""}
        (call $say (i32.const ${READY.charCodeAt(0)}) (i32.const 0)))
      (func $offset (result i32)
        (call $iov ${at(0)} (i32.const 1))
        (call $must (call $fd_write (global.get $alias) ${at(128)} (i32.const 1) ${at(136)}))
        (call $must (call $fd_tell (global.get $file) ${at(136)}))
        (i32.load ${at(136)}))
      (func $ready (result i32)
        (i64.store ${at(320)} (i64.const 0))
        (i32.store8 ${at(328)} (i32.const 1))
        (i32.store ${at(336)} (global.get $master))
        (i64.store ${at(368)} (i64.const 0))
        (i32.store8 ${at(376)} (i32.const 0))
        (i32.store ${at(384)} (i32.const 1))
        (i64.store ${at(392)} (i64.const 0))
        (i32.store ${at(424)} (i32.const 0))
        (i32.store ${at(456)} (i32.const 0))
        (call $must (call $poll ${at(320)} ${at(416)} (i32.const 2) ${at(136)}))
        (i32.or (call $readable ${at(416)}) (call $readable ${at(448)})))
      ;; The expired clock and the descriptor may be reported in either order.
      (func $readable (param $event i32) (result i32)
        (i32.and (i32.eqz (i32.load16_u offset=8 (local.get $event)))
          (i32.eq (i32.load8_u offset=10 (local.get $event)) (i32.const 1))))
      (func $put (result i32)
        (i32.store8 ${at(512)} (i32.const 97))
        (call $iov ${at(512)} (i32.const 1))
        (call $fd_write (global.get $slave) ${at(128)} (i32.const 1) ${at(136)}))
      ;; errno, count and first byte.
      (func $take (result i32) (local $rc i32)
        (i32.store ${at(136)} (i32.const 0))
        (i32.store ${at(520)} (i32.const 0))
        (call $iov ${at(520)} (i32.const 4))
        (local.set $rc (call $fd_read (global.get $master) ${at(128)} (i32.const 1) ${at(136)}))
        (i32.or (i32.shl (local.get $rc) (i32.const 16))
          (i32.or (i32.shl (i32.load ${at(136)}) (i32.const 8)) (i32.load8_u ${at(520)}))))
      (func $window (result i32)
        (i32.store ${at(192)} (i32.const 0))
        (call $must (call $ioctl (global.get $slave) (i32.const ${TtyIoctl.TIOCGWINSZ}) ${at(192)}))
        (i32.load ${at(192)}))
      (func $reply (param $ask i32)
        ${answer(Ask.FILE, "(call $offset)")}
        ${answer(Ask.FILE_CLOSE, "(call $fd_close (global.get $alias))")}
        ${answer(Ask.POLL, "(call $ready)")}
        ${answer(Ask.WRITE, "(call $put)")}
        ${answer(Ask.READ, "(call $take)")}
        ${answer(Ask.WINDOW, "(call $window)")}
        ${answer(Ask.CLOSE_COPY, "(call $fd_close (global.get $copy))")}
        ${answer(Ask.CLOSE_LAST, "(call $fd_close (global.get $slave))")}
        ${request ? answer(Ask.EXEC, `(call $exec ${at(1024)} (i32.const ${request.length}))`) : ""}
        ${answer(Ask.OPEN_PTY, `(call $openpt (i32.const ${TtyOpenFlag.NOCTTY}) ${at(64)})`)}
        (call $exit (i32.const 7)))
      (func (export "_start") (local $rc i32)
        ${companion ? "" : "(drop (global.get $ref))"}
        (call $setup)
        (loop $retry
          (local.set $rc
            (call $sleep_read (i32.const 0) (i32.const 256) (i32.const 1) (i32.const 280)))
          (if (i32.eqz (local.get $rc)) (then
            (call $reply (i32.load8_u (i32.const 512)))
            (br $retry)))
          (if (i32.ne (local.get $rc) (i32.const ${SLEEP_YIELD_RC})) (then unreachable))
          (local.set $rc (call $reserve (i32.const ${SLEEP_ARENA}) (i32.const ${abi.static_arena.bytes})))
          (br_if $retry (i32.eq (local.get $rc) (i32.const ${-EINVAL})))
          (br_if $retry (i32.eq (local.get $rc) (i32.const ${-EAGAIN})))
          (if (local.get $rc) (then unreachable))
          (drop (call $suspend (i32.const ${SLEEP_ARENA}) (i32.const ${abi.static_arena.bytes})))
          (drop (call $resume))
          (br $retry))))`,
  )
  const prepare = await loadWafflify()
  return prepare(bytes, InterruptProfile.Ordinary)
}
