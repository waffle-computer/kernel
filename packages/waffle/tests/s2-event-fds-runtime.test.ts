import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { EAGAIN, EINVAL, SUCCESS } from "../core/control/errno.js"
import { FDFLAG_NONBLOCK } from "../core/fd-flags.js"
import {
  EventfdFlag,
  SignalfdFlag,
  SignalfdSiginfoLayout,
  TimerfdClockId,
} from "../core/wasi/event-fd-constants.js"
import { SignalMaskHow } from "../proc/signals.js"
import { Signal } from "../proc/types.js"
import type { Runtime } from "../runtime.js"
import { compileWat, createPreview1Runtime } from "./fixtures/preview1-runtime.js"

const EVENTFD_PROG = "/bin/s2-eventfd"
const TIMERFD_PROG = "/bin/s2-timerfd"
const SIGNALFD_PROG = "/bin/s2-signalfd"
const EXEC_PARENT_PROG = "/bin/s2-exec-parent"
const EXEC_CHILD_PROG = "/bin/s2-exec-child"
const FORK_SIGNALFD_PROG = "/bin/s2-fork-signalfd"

const USR1_BIT = 1n << BigInt(Signal.SIGUSR1 - 1)
const USR2_BIT = 1n << BigInt(Signal.SIGUSR2 - 1)

/** Shared WAT helper fragment for writing an 8-byte little-endian u64 or reading via fd_read/fd_write. */
function iovHelpersWat(): string {
  return `
  (func $read_bytes (param $fd i32) (param $buf i32) (param $len i32) (param $out i32) (result i32)
    (i32.store (i32.const 16) (local.get $buf))
    (i32.store (i32.const 20) (local.get $len))
    (call $fd_read (local.get $fd) (i32.const 16) (i32.const 1) (local.get $out)))
  (func $write_bytes (param $fd i32) (param $buf i32) (param $len i32) (param $out i32) (result i32)
    (i32.store (i32.const 16) (local.get $buf))
    (i32.store (i32.const 20) (local.get $len))
    (call $fd_write (local.get $fd) (i32.const 16) (i32.const 1) (local.get $out)))
  (func $emit_stdout (param $ptr i32) (param $len i32)
    (drop (call $write_bytes (i32.const 1) (local.get $ptr) (local.get $len) (i32.const 32))))
  `
}

function eventfdGuestWat(): string {
  return `(module
  (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_fdstat_set_flags" (func $fd_set_flags (param i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "poll_oneoff" (func $poll_oneoff (param i32 i32 i32 i32) (result i32)))
  (import "runtime_proc" "eventfd" (func $eventfd (param i32 i32) (result i32)))
  (import "runtime_proc" "dup" (func $dup (param i32) (result i32)))
  (memory (export "memory") 1)
  ${iovHelpersWat()}
  (func (export "_start")
    (local $efd i32)
    (local $dupfd i32)
    (local $semfd i32)
    ;; Create counter eventfd(5, 0), write 7 via dup, read 12 via original.
    (local.set $efd (call $eventfd (i32.const 5) (i32.const 0)))
    (local.set $dupfd (call $dup (local.get $efd)))
    (i64.store (i32.const 128) (i64.const 7))
    (i32.store (i32.const 512) (call $write_bytes (local.get $dupfd) (i32.const 128) (i32.const 8) (i32.const 64)))
    ;; poll_oneoff subscription for FD_READ (tag=1, userdata=77, fd=$efd) at 256, event out at 320.
    (i64.store (i32.const 256) (i64.const 77))
    (i32.store8 (i32.const 264) (i32.const 1))
    (i32.store (i32.const 272) (local.get $efd))
    (i32.store (i32.const 516) (call $poll_oneoff (i32.const 256) (i32.const 320) (i32.const 1) (i32.const 68)))
    (i32.store (i32.const 520) (i32.load (i32.const 68)))
    ;; Read 8 bytes -> expect 12.
    (i32.store (i32.const 524) (call $read_bytes (local.get $efd) (i32.const 136) (i32.const 8) (i32.const 64)))
    (i64.store (i32.const 528) (i64.load (i32.const 136)))
    ;; Set FDFLAG_NONBLOCK via fd_fdstat_set_flags and verify empty read returns EAGAIN.
    (i32.store (i32.const 536) (call $fd_set_flags (local.get $efd) (i32.const ${FDFLAG_NONBLOCK})))
    (i32.store (i32.const 540) (call $read_bytes (local.get $efd) (i32.const 136) (i32.const 8) (i32.const 64)))
    ;; Short read (<8 bytes) and UINT64_MAX write must return EINVAL.
    (i32.store (i32.const 544) (call $read_bytes (local.get $efd) (i32.const 136) (i32.const 4) (i32.const 64)))
    (i64.store (i32.const 128) (i64.const -1))
    (i32.store (i32.const 548) (call $write_bytes (local.get $efd) (i32.const 128) (i32.const 8) (i32.const 64)))
    ;; EFD_SEMAPHORE | EFD_NONBLOCK with init=2 -> two reads return 1, 1, third EAGAIN.
    (local.set $semfd (call $eventfd (i32.const 2) (i32.const ${EventfdFlag.SEMAPHORE | EventfdFlag.NONBLOCK})))
    (drop (call $read_bytes (local.get $semfd) (i32.const 144) (i32.const 8) (i32.const 64)))
    (i64.store (i32.const 552) (i64.load (i32.const 144)))
    (drop (call $read_bytes (local.get $semfd) (i32.const 144) (i32.const 8) (i32.const 64)))
    (i64.store (i32.const 560) (i64.load (i32.const 144)))
    (i32.store (i32.const 568) (call $read_bytes (local.get $semfd) (i32.const 144) (i32.const 8) (i32.const 64)))
    (drop (call $fd_close (local.get $dupfd)))
    (drop (call $fd_close (local.get $efd)))
    (drop (call $fd_close (local.get $semfd)))
    (call $emit_stdout (i32.const 512) (i32.const 60))))`
}

function timerfdGuestWat(): string {
  return `(module
  (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
  (import "wasi_snapshot_preview1" "poll_oneoff" (func $poll_oneoff (param i32 i32 i32 i32) (result i32)))
  (import "runtime_proc" "timerfd_create" (func $tfd_create (param i32 i32) (result i32)))
  (import "runtime_proc" "timerfd_settime" (func $tfd_settime (param i32 i32 i32 i32) (result i32)))
  (import "runtime_proc" "timerfd_gettime" (func $tfd_gettime (param i32 i32) (result i32)))
  (memory (export "memory") 1)
  ${iovHelpersWat()}
  (func (export "_start")
    (local $tfd i32)
    (local.set $tfd (call $tfd_create (i32.const ${TimerfdClockId.MONOTONIC}) (i32.const 0)))
    ;; Arm 15ms initial, 15ms interval (itimerspec at 128: interval=15ms, value=15ms).
    (i64.store (i32.const 128) (i64.const 0))
    (i64.store (i32.const 136) (i64.const 15000000))
    (i64.store (i32.const 144) (i64.const 0))
    (i64.store (i32.const 152) (i64.const 15000000))
    (i32.store (i32.const 512) (call $tfd_settime (local.get $tfd) (i32.const 0) (i32.const 128) (i32.const 160)))
    ;; timerfd_gettime into 192 -> interval_nsec must be 15_000_000.
    (i32.store (i32.const 516) (call $tfd_gettime (local.get $tfd) (i32.const 192)))
    (i64.store (i32.const 520) (i64.load (i32.const 200)))
    ;; Blocking poll_oneoff waiting for timer expiry.
    (i64.store (i32.const 256) (i64.const 88))
    (i32.store8 (i32.const 264) (i32.const 1))
    (i32.store (i32.const 272) (local.get $tfd))
    (i32.store (i32.const 528) (call $poll_oneoff (i32.const 256) (i32.const 320) (i32.const 1) (i32.const 68)))
    (i32.store (i32.const 532) (i32.load (i32.const 68)))
    ;; Blocking fd_read returns >= 1 expiration.
    (i32.store (i32.const 536) (call $read_bytes (local.get $tfd) (i32.const 224) (i32.const 8) (i32.const 64)))
    (i64.store (i32.const 544) (i64.load (i32.const 224)))
    ;; Blocking second read waits for periodic tick (>= 1).
    (i32.store (i32.const 552) (call $read_bytes (local.get $tfd) (i32.const 224) (i32.const 8) (i32.const 64)))
    (i64.store (i32.const 560) (i64.load (i32.const 224)))
    ;; write() on timerfd must return EINVAL.
    (i32.store (i32.const 568) (call $write_bytes (local.get $tfd) (i32.const 224) (i32.const 8) (i32.const 64)))
    (drop (call $fd_close (local.get $tfd)))
    (call $emit_stdout (i32.const 512) (i32.const 60))))`
}

function signalfdGuestWat(): string {
  return `(module
  (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
  (import "wasi_snapshot_preview1" "poll_oneoff" (func $poll_oneoff (param i32 i32 i32 i32) (result i32)))
  (import "runtime_proc" "getpid" (func $getpid (result i32)))
  (import "runtime_proc" "kill" (func $kill (param i32 i32) (result i32)))
  (import "runtime_proc" "signal_mask" (func $signal_mask (param i32 i32 i32) (result i32)))
  (import "runtime_proc" "signalfd" (func $signalfd (param i32 i32 i32) (result i32)))
  (memory (export "memory") 1)
  ${iovHelpersWat()}
  (func (export "_start")
    (local $sfd i32)
    (local $pid i32)
    (local.set $pid (call $getpid))
    ;; Block SIGUSR1 | SIGUSR2 via signal_mask(BLOCK, 128, 0).
    (i64.store (i32.const 128) (i64.const ${USR1_BIT | USR2_BIT}))
    (drop (call $signal_mask (i32.const ${SignalMaskHow.BLOCK}) (i32.const 128) (i32.const 0)))
    ;; Open signalfd(-1, mask(USR1|USR2), SFD_NONBLOCK).
    (local.set $sfd (call $signalfd (i32.const -1) (i32.const 128) (i32.const ${SignalfdFlag.NONBLOCK})))
    ;; Empty nonblock read -> EAGAIN.
    (i32.store (i32.const 512) (call $read_bytes (local.get $sfd) (i32.const 1024) (i32.const 256) (i32.const 64)))
    ;; Send SIGUSR1 and SIGUSR2 to self.
    (drop (call $kill (local.get $pid) (i32.const ${Signal.SIGUSR1})))
    (drop (call $kill (local.get $pid) (i32.const ${Signal.SIGUSR2})))
    ;; poll_oneoff reports readable.
    (i64.store (i32.const 256) (i64.const 99))
    (i32.store8 (i32.const 264) (i32.const 1))
    (i32.store (i32.const 272) (local.get $sfd))
    (i32.store (i32.const 516) (call $poll_oneoff (i32.const 256) (i32.const 320) (i32.const 1) (i32.const 68)))
    (i32.store (i32.const 520) (i32.load (i32.const 68)))
    ;; Multi-128B read (256 bytes) drains BOTH SIGUSR1 and SIGUSR2 in one read!
    (i32.store (i32.const 524) (call $read_bytes (local.get $sfd) (i32.const 1024) (i32.const 256) (i32.const 64)))
    (i32.store (i32.const 528) (i32.load (i32.const 64)))
    (i32.store (i32.const 532) (i32.load (i32.const ${1024 + SignalfdSiginfoLayout.SIGNO})))
    (i32.store (i32.const 536) (i32.load (i32.const ${1024 + SignalfdSiginfoLayout.BYTES + SignalfdSiginfoLayout.SIGNO})))
    ;; Update mask on existing fd with flags=0 -> O_NONBLOCK must survive (read still returns EAGAIN).
    (i64.store (i32.const 128) (i64.const ${USR1_BIT}))
    (i32.store (i32.const 540) (call $signalfd (local.get $sfd) (i32.const 128) (i32.const 0)))
    (i32.store (i32.const 544) (call $read_bytes (local.get $sfd) (i32.const 1024) (i32.const 128) (i32.const 64)))
    ;; Read < 128 bytes -> EINVAL; write -> EINVAL.
    (i32.store (i32.const 548) (call $read_bytes (local.get $sfd) (i32.const 1024) (i32.const 64) (i32.const 64)))
    (i32.store (i32.const 552) (call $write_bytes (local.get $sfd) (i32.const 1024) (i32.const 128) (i32.const 64)))
    (drop (call $fd_close (local.get $sfd)))
    (call $emit_stdout (i32.const 512) (i32.const 44))))`
}

/**
 * Exec successor with ZERO `runtime_proc` imports! Only imports `wasi_snapshot_preview1.fd_read`
 * and `fd_write`, proving inherited eventfd/timerfd/signalfd materialize automatically on startup.
 */
function execZeroImportChildWat(efdFd: number, tfdFd: number, sfdFd: number): string {
  return `(module
  (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
  (memory (export "memory") 1)
  ${iovHelpersWat()}
  (func (export "_start")
    ;; Read inherited eventfd (8B u64) -> store at 512..520.
    (i32.store (i32.const 512) (call $read_bytes (i32.const ${efdFd}) (i32.const 520) (i32.const 8) (i32.const 64)))
    ;; Read inherited timerfd (8B u64, blocks until 10ms expiry) -> store at 528..540.
    (i32.store (i32.const 528) (call $read_bytes (i32.const ${tfdFd}) (i32.const 536) (i32.const 8) (i32.const 64)))
    ;; Read inherited signalfd (128B siginfo) -> store errno at 544 and ssi_signo at 548.
    (i32.store (i32.const 544) (call $read_bytes (i32.const ${sfdFd}) (i32.const 1024) (i32.const 128) (i32.const 64)))
    (i32.store (i32.const 548) (i32.load (i32.const ${1024 + SignalfdSiginfoLayout.SIGNO})))
    (call $emit_stdout (i32.const 512) (i32.const 40))))`
}

function execParentWat(execJson: string): string {
  const bytes = new TextEncoder().encode(execJson)
  const hex = Array.from(bytes, (b) => `\\${b.toString(16).padStart(2, "0")}`).join("")
  return `(module
  (import "runtime_proc" "eventfd" (func $eventfd (param i32 i32) (result i32)))
  (import "runtime_proc" "timerfd_create" (func $tfd_create (param i32 i32) (result i32)))
  (import "runtime_proc" "timerfd_settime" (func $tfd_settime (param i32 i32 i32 i32) (result i32)))
  (import "runtime_proc" "signalfd" (func $signalfd (param i32 i32 i32) (result i32)))
  (import "runtime_proc" "signal_mask" (func $signal_mask (param i32 i32 i32) (result i32)))
  (import "runtime_proc" "getpid" (func $getpid (result i32)))
  (import "runtime_proc" "kill" (func $kill (param i32 i32) (result i32)))
  (import "runtime_proc" "exec" (func $exec (param i32 i32) (result i32)))
  (memory (export "memory") 1)
  (data (i32.const 2048) "${hex}")
  (func (export "_start")
    (local $efd i32)
    (local $tfd i32)
    (local $sfd i32)
    ;; Preopen "/" is fd 3, so these land on fds 4, 5, 6 (no O_CLOEXEC).
    (local.set $efd (call $eventfd (i32.const 42) (i32.const 0)))
    (local.set $tfd (call $tfd_create (i32.const ${TimerfdClockId.MONOTONIC}) (i32.const 0)))
    (i64.store (i32.const 128) (i64.const 0))
    (i64.store (i32.const 136) (i64.const 0))
    (i64.store (i32.const 144) (i64.const 0))
    (i64.store (i32.const 152) (i64.const 10000000))
    (drop (call $tfd_settime (local.get $tfd) (i32.const 0) (i32.const 128) (i32.const 0)))
    (i64.store (i32.const 256) (i64.const ${USR1_BIT}))
    (drop (call $signal_mask (i32.const ${SignalMaskHow.BLOCK}) (i32.const 256) (i32.const 0)))
    (local.set $sfd (call $signalfd (i32.const -1) (i32.const 256) (i32.const 0)))
    (drop (call $kill (call $getpid) (i32.const ${Signal.SIGUSR1})))
    (drop (call $exec (i32.const 2048) (i32.const ${bytes.byteLength})))))`
}

function forkSignalfdWat(): string {
  return `(module
  (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
  (import "runtime_proc" "fork_begin" (func $fork_begin (result i32)))
  (import "runtime_proc" "fork_exit" (func $fork_exit (param i32) (result i32)))
  (import "runtime_proc" "fork_restore" (func $fork_restore (result i32)))
  (import "runtime_proc" "getpid" (func $getpid (result i32)))
  (import "runtime_proc" "kill" (func $kill (param i32 i32) (result i32)))
  (import "runtime_proc" "signal_mask" (func $signal_mask (param i32 i32 i32) (result i32)))
  (import "runtime_proc" "signalfd" (func $signalfd (param i32 i32 i32) (result i32)))
  (memory (export "memory") 1)
  ${iovHelpersWat()}
  (func (export "_start")
    (local $sfd i32)
    (local $child i32)
    ;; Block SIGUSR1 and open signalfd BEFORE fork.
    (i64.store (i32.const 128) (i64.const ${USR1_BIT}))
    (drop (call $signal_mask (i32.const ${SignalMaskHow.BLOCK}) (i32.const 128) (i32.const 0)))
    (local.set $sfd (call $signalfd (i32.const -1) (i32.const 128) (i32.const ${SignalfdFlag.NONBLOCK})))
    (local.set $child (call $fork_begin))
    (if (i32.eqz (local.get $child))
      (then
        ;; Child mode: raise SIGUSR1 on child's OWN pid and read it via the inherited signalfd!
        (drop (call $kill (call $getpid) (i32.const ${Signal.SIGUSR1})))
        (i32.store (i32.const 512) (call $read_bytes (local.get $sfd) (i32.const 1024) (i32.const 128) (i32.const 64)))
        (i32.store (i32.const 516) (i32.load (i32.const ${1024 + SignalfdSiginfoLayout.SIGNO})))
        ;; Second read must be EAGAIN (drained).
        (i32.store (i32.const 520) (call $read_bytes (local.get $sfd) (i32.const 1024) (i32.const 128) (i32.const 64)))
        (call $emit_stdout (i32.const 512) (i32.const 12))
        (drop (call $fork_exit (i32.const 0)))
        (drop (call $fork_restore))))
    ;; Back in parent: parent's signalfd must STILL be empty (EAGAIN)!
    (i32.store (i32.const 524) (call $read_bytes (local.get $sfd) (i32.const 1024) (i32.const 128) (i32.const 64)))
    (call $emit_stdout (i32.const 524) (i32.const 4))))`
}

let runtime: Runtime | undefined

beforeAll(async () => {
  runtime = createPreview1Runtime()
  const programs: readonly [string, string][] = [
    [EVENTFD_PROG, eventfdGuestWat()],
    [TIMERFD_PROG, timerfdGuestWat()],
    [SIGNALFD_PROG, signalfdGuestWat()],
    [EXEC_CHILD_PROG, execZeroImportChildWat(4, 5, 6)],
    [
      EXEC_PARENT_PROG,
      execParentWat(
        JSON.stringify({
          executable: EXEC_CHILD_PROG,
          argv: [EXEC_CHILD_PROG],
          env: {},
          cwd: "/",
          fds: [],
          exactDescriptors: true,
        }),
      ),
    ],
    [FORK_SIGNALFD_PROG, forkSignalfdWat()],
  ]
  for (const [path, wat] of programs) {
    const source = await compileWat(`${path.slice(5)}.wat`, wat)
    runtime.registerProgram(path, { adapter: "preview1", source })
    await runtime.filesystem.writeFile(path, source, { mode: 0o755 })
  }
}, 30_000)

afterAll(async () => {
  await runtime?.dispose()
})

describe("Slice S2: end-to-end multi-Worker runtime tests", () => {
  test("eventfd: dup, poll_oneoff, fd_fdstat_set_flags(FDFLAG_NONBLOCK), EINVAL checks, and EFD_SEMAPHORE", async () => {
    const run = await runtime!.run(EVENTFD_PROG, [], { stdout: { limitBytes: 256 } })
    expect(run.exit).toMatchObject({ kind: "exited", code: 0 })
    const dv = new DataView(run.stdout.bytes.buffer, run.stdout.bytes.byteOffset)
    expect(dv.getUint32(0, true)).toBe(SUCCESS)
    expect(dv.getUint32(4, true)).toBe(SUCCESS)
    expect(dv.getUint32(8, true)).toBe(1)
    expect(dv.getUint32(12, true)).toBe(SUCCESS)
    expect(dv.getBigUint64(16, true)).toBe(12n)
    expect(dv.getUint32(24, true)).toBe(SUCCESS)
    expect(dv.getUint32(28, true)).toBe(EAGAIN)
    expect(dv.getUint32(32, true)).toBe(EINVAL)
    expect(dv.getUint32(36, true)).toBe(EINVAL)
    expect(dv.getBigUint64(40, true)).toBe(1n)
    expect(dv.getBigUint64(48, true)).toBe(1n)
    expect(dv.getUint32(56, true)).toBe(EAGAIN)
  }, 20_000)

  test("timerfd: settime, gettime, blocking poll_oneoff, blocking periodic fd_read, and write EINVAL", async () => {
    const run = await runtime!.run(TIMERFD_PROG, [], { stdout: { limitBytes: 256 } })
    expect(run.exit).toMatchObject({ kind: "exited", code: 0 })
    const dv = new DataView(run.stdout.bytes.buffer, run.stdout.bytes.byteOffset)
    expect(dv.getUint32(0, true)).toBe(SUCCESS)
    expect(dv.getUint32(4, true)).toBe(SUCCESS)
    expect(dv.getBigInt64(8, true)).toBe(15_000_000n)
    expect(dv.getUint32(16, true)).toBe(SUCCESS)
    expect(dv.getUint32(20, true)).toBe(1)
    expect(dv.getUint32(24, true)).toBe(SUCCESS)
    expect(dv.getBigUint64(32, true)).toBeGreaterThanOrEqual(1n)
    expect(dv.getUint32(40, true)).toBe(SUCCESS)
    expect(dv.getBigUint64(48, true)).toBeGreaterThanOrEqual(1n)
    expect(dv.getUint32(56, true)).toBe(EINVAL)
  }, 20_000)

  test("signalfd: poll_oneoff, multi-128B drain, mask update preserving O_NONBLOCK, and EINVAL checks", async () => {
    const run = await runtime!.run(SIGNALFD_PROG, [], { stdout: { limitBytes: 256 } })
    expect(run.exit).toMatchObject({ kind: "exited", code: 0 })
    const dv = new DataView(run.stdout.bytes.buffer, run.stdout.bytes.byteOffset)
    expect(dv.getUint32(0, true)).toBe(EAGAIN)
    expect(dv.getUint32(4, true)).toBe(SUCCESS)
    expect(dv.getUint32(8, true)).toBe(1)
    expect(dv.getUint32(12, true)).toBe(SUCCESS)
    expect(dv.getUint32(16, true)).toBe(2 * SignalfdSiginfoLayout.BYTES)
    const signos = [dv.getUint32(20, true), dv.getUint32(24, true)].sort((a, b) => a - b)
    expect(signos).toEqual([Signal.SIGUSR1, Signal.SIGUSR2])
    expect(dv.getInt32(28, true)).toBeGreaterThanOrEqual(0)
    expect(dv.getUint32(32, true)).toBe(EAGAIN)
    expect(dv.getUint32(36, true)).toBe(EINVAL)
    expect(dv.getUint32(40, true)).toBe(EINVAL)
  }, 20_000)

  test("exec successor with ZERO runtime_proc constructor imports reads inherited eventfd, timerfd, and signalfd", async () => {
    const run = await runtime!.run(EXEC_PARENT_PROG, [], { stdout: { limitBytes: 256 } })
    expect(run.exit).toMatchObject({ kind: "exited", code: 0 })
    const dv = new DataView(run.stdout.bytes.buffer, run.stdout.bytes.byteOffset)
    // eventfd: errno=0, value=42n
    expect(dv.getUint32(0, true)).toBe(SUCCESS)
    expect(dv.getBigUint64(8, true)).toBe(42n)
    // timerfd: errno=0, expirations>=1n
    expect(dv.getUint32(16, true)).toBe(SUCCESS)
    expect(dv.getBigUint64(24, true)).toBeGreaterThanOrEqual(1n)
    // signalfd: errno=0, ssi_signo=SIGUSR1
    expect(dv.getUint32(32, true)).toBe(SUCCESS)
    expect(dv.getUint32(36, true)).toBe(Signal.SIGUSR1)
  }, 20_000)

  test("fork child reads child's own signals through inherited signalfd without leaking to parent", async () => {
    const run = await runtime!.run(FORK_SIGNALFD_PROG, [], { stdout: { limitBytes: 256 } })
    expect(run.exit).toMatchObject({ kind: "exited", code: 0 })
    const dv = new DataView(run.stdout.bytes.buffer, run.stdout.bytes.byteOffset)
    expect(dv.getUint32(0, true)).toBe(SUCCESS)
    expect(dv.getUint32(4, true)).toBe(Signal.SIGUSR1)
    expect(dv.getUint32(8, true)).toBe(EAGAIN)
    expect(dv.getUint32(12, true)).toBe(EAGAIN)
  }, 20_000)
})
