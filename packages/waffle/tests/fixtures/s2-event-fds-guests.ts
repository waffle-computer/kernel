import wabt from "wabt"
import { FDFLAG_NONBLOCK } from "../../core/fd-flags.js"
import { RIGHT_FD_READ } from "../../core/rights.js"
import {
  EventfdFlag,
  SignalfdFlag,
  SignalfdSiginfoLayout,
  TimerfdClockId,
} from "../../core/wasi/event-fd-constants.js"
import { SignalMaskHow } from "../../proc/signals.js"
import { Signal } from "../../proc/types.js"
import { S2_GUEST_PATHS } from "./s2-event-fds-check.js"

const USR1_BIT = 1n << BigInt(Signal.SIGUSR1 - 1)
const USR2_BIT = 1n << BigInt(Signal.SIGUSR2 - 1)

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
    (local.set $efd (call $eventfd (i32.const 5) (i32.const 0)))
    (local.set $dupfd (call $dup (local.get $efd)))
    (i64.store (i32.const 128) (i64.const 7))
    (i32.store (i32.const 512) (call $write_bytes (local.get $dupfd) (i32.const 128) (i32.const 8) (i32.const 64)))
    (i64.store (i32.const 256) (i64.const 77))
    (i32.store8 (i32.const 264) (i32.const 1))
    (i32.store (i32.const 272) (local.get $efd))
    (i32.store (i32.const 516) (call $poll_oneoff (i32.const 256) (i32.const 320) (i32.const 1) (i32.const 68)))
    (i32.store (i32.const 520) (i32.load (i32.const 68)))
    (i32.store (i32.const 524) (call $read_bytes (local.get $efd) (i32.const 136) (i32.const 8) (i32.const 64)))
    (i64.store (i32.const 528) (i64.load (i32.const 136)))
    (i32.store (i32.const 536) (call $fd_set_flags (local.get $efd) (i32.const ${FDFLAG_NONBLOCK})))
    (i32.store (i32.const 540) (call $read_bytes (local.get $efd) (i32.const 136) (i32.const 8) (i32.const 64)))
    (i32.store (i32.const 544) (call $read_bytes (local.get $efd) (i32.const 136) (i32.const 4) (i32.const 64)))
    (i64.store (i32.const 128) (i64.const -1))
    (i32.store (i32.const 548) (call $write_bytes (local.get $efd) (i32.const 128) (i32.const 8) (i32.const 64)))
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
    (i64.store (i32.const 128) (i64.const 0))
    (i64.store (i32.const 136) (i64.const 15000000))
    (i64.store (i32.const 144) (i64.const 0))
    (i64.store (i32.const 152) (i64.const 15000000))
    (i32.store (i32.const 512) (call $tfd_settime (local.get $tfd) (i32.const 0) (i32.const 128) (i32.const 160)))
    (i32.store (i32.const 516) (call $tfd_gettime (local.get $tfd) (i32.const 192)))
    (i64.store (i32.const 520) (i64.load (i32.const 200)))
    (i64.store (i32.const 256) (i64.const 88))
    (i32.store8 (i32.const 264) (i32.const 1))
    (i32.store (i32.const 272) (local.get $tfd))
    (i32.store (i32.const 528) (call $poll_oneoff (i32.const 256) (i32.const 320) (i32.const 1) (i32.const 68)))
    (i32.store (i32.const 532) (i32.load (i32.const 68)))
    (i32.store (i32.const 536) (call $read_bytes (local.get $tfd) (i32.const 224) (i32.const 8) (i32.const 64)))
    (i64.store (i32.const 544) (i64.load (i32.const 224)))
    (i32.store (i32.const 552) (call $read_bytes (local.get $tfd) (i32.const 224) (i32.const 8) (i32.const 64)))
    (i64.store (i32.const 560) (i64.load (i32.const 224)))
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
    (i64.store (i32.const 128) (i64.const ${USR1_BIT | USR2_BIT}))
    (drop (call $signal_mask (i32.const ${SignalMaskHow.BLOCK}) (i32.const 128) (i32.const 0)))
    (local.set $sfd (call $signalfd (i32.const -1) (i32.const 128) (i32.const ${SignalfdFlag.NONBLOCK})))
    (i32.store (i32.const 512) (call $read_bytes (local.get $sfd) (i32.const 1024) (i32.const 256) (i32.const 64)))
    (drop (call $kill (local.get $pid) (i32.const ${Signal.SIGUSR1})))
    (drop (call $kill (local.get $pid) (i32.const ${Signal.SIGUSR2})))
    (i64.store (i32.const 256) (i64.const 99))
    (i32.store8 (i32.const 264) (i32.const 1))
    (i32.store (i32.const 272) (local.get $sfd))
    (i32.store (i32.const 516) (call $poll_oneoff (i32.const 256) (i32.const 320) (i32.const 1) (i32.const 68)))
    (i32.store (i32.const 520) (i32.load (i32.const 68)))
    (i32.store (i32.const 524) (call $read_bytes (local.get $sfd) (i32.const 1024) (i32.const 256) (i32.const 64)))
    (i32.store (i32.const 528) (i32.load (i32.const 64)))
    (i32.store (i32.const 532) (i32.load (i32.const ${1024 + SignalfdSiginfoLayout.SIGNO})))
    (i32.store (i32.const 536) (i32.load (i32.const ${1024 + SignalfdSiginfoLayout.BYTES + SignalfdSiginfoLayout.SIGNO})))
    (i64.store (i32.const 128) (i64.const ${USR1_BIT}))
    (i32.store (i32.const 540) (call $signalfd (local.get $sfd) (i32.const 128) (i32.const 0)))
    (i32.store (i32.const 544) (call $read_bytes (local.get $sfd) (i32.const 1024) (i32.const 128) (i32.const 64)))
    (i32.store (i32.const 548) (call $read_bytes (local.get $sfd) (i32.const 1024) (i32.const 64) (i32.const 64)))
    (i32.store (i32.const 552) (call $write_bytes (local.get $sfd) (i32.const 1024) (i32.const 128) (i32.const 64)))
    (drop (call $fd_close (local.get $sfd)))
    (call $emit_stdout (i32.const 512) (i32.const 44))))`
}

function execZeroImportChildWat(efdFd: number, tfdFd: number, sfdFd: number): string {
  return `(module
  (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
  (memory (export "memory") 1)
  ${iovHelpersWat()}
  (func (export "_start")
    (i32.store (i32.const 512) (call $read_bytes (i32.const ${efdFd}) (i32.const 520) (i32.const 8) (i32.const 64)))
    (i32.store (i32.const 528) (call $read_bytes (i32.const ${tfdFd}) (i32.const 536) (i32.const 8) (i32.const 64)))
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
    (i64.store (i32.const 128) (i64.const ${USR1_BIT}))
    (drop (call $signal_mask (i32.const ${SignalMaskHow.BLOCK}) (i32.const 128) (i32.const 0)))
    (local.set $sfd (call $signalfd (i32.const -1) (i32.const 128) (i32.const ${SignalfdFlag.NONBLOCK})))
    (local.set $child (call $fork_begin))
    (if (i32.eqz (local.get $child))
      (then
        (drop (call $kill (call $getpid) (i32.const ${Signal.SIGUSR1})))
        (i32.store (i32.const 512) (call $read_bytes (local.get $sfd) (i32.const 1024) (i32.const 128) (i32.const 64)))
        (i32.store (i32.const 516) (i32.load (i32.const ${1024 + SignalfdSiginfoLayout.SIGNO})))
        (i32.store (i32.const 520) (call $read_bytes (local.get $sfd) (i32.const 1024) (i32.const 128) (i32.const 64)))
        (call $emit_stdout (i32.const 512) (i32.const 12))
        (drop (call $fork_exit (i32.const 0)))
        (drop (call $fork_restore))))
    (i32.store (i32.const 524) (call $read_bytes (local.get $sfd) (i32.const 1024) (i32.const 128) (i32.const 64)))
    (call $emit_stdout (i32.const 524) (i32.const 4))))`
}

function scmRightsEventFdsWat(): string {
  return `(module
  (import "runtime_net" "socketpair" (func $socketpair (param i32 i32 i32 i32) (result i32)))
  (import "runtime_net" "sendmsg" (func $sendmsg (param i32 i32 i32 i32 i32 i32 i32 i32 i32) (result i32)))
  (import "runtime_net" "recvmsg" (func $recvmsg (param i32 i32 i32 i32 i32 i32 i32 i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_fdstat_set_rights" (func $fd_set_rights (param i32 i64 i64) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
  (import "runtime_proc" "eventfd" (func $eventfd (param i32 i32) (result i32)))
  (import "runtime_proc" "timerfd_create" (func $tfd_create (param i32 i32) (result i32)))
  (import "runtime_proc" "timerfd_settime" (func $tfd_settime (param i32 i32 i32 i32) (result i32)))
  (import "runtime_proc" "signalfd" (func $signalfd (param i32 i32 i32) (result i32)))
  (import "runtime_proc" "signal_mask" (func $signal_mask (param i32 i32 i32) (result i32)))
  (import "runtime_proc" "getpid" (func $getpid (result i32)))
  (import "runtime_proc" "kill" (func $kill (param i32 i32) (result i32)))
  (memory (export "memory") 1)
  (data (i32.const 96) "ab")
  ${iovHelpersWat()}
  (func $check (param $err i32)
    (if (local.get $err) (then (call $proc_exit (local.get $err)))))
  (func (export "_start")
    (local $s0 i32)
    (local $s1 i32)
    (local $efd i32)
    (local $tfd i32)
    (local $sfd i32)
    (local $roEfd i32)
    ;; socketpair(AF_UNIX=3, SOCK_STREAM=1, 0, ptr=100)
    (call $check (call $socketpair (i32.const 3) (i32.const 1) (i32.const 0) (i32.const 100)))
    (local.set $s0 (i32.load (i32.const 100)))
    (local.set $s1 (i32.load (i32.const 104)))
    ;; Create eventfd(19), timerfd(10ms), signalfd(SIGUSR1) with SIGUSR1 pending.
    (local.set $efd (call $eventfd (i32.const 19) (i32.const 0)))
    (local.set $tfd (call $tfd_create (i32.const ${TimerfdClockId.MONOTONIC}) (i32.const 0)))
    (i64.store (i32.const 128) (i64.const 0))
    (i64.store (i32.const 136) (i64.const 0))
    (i64.store (i32.const 144) (i64.const 0))
    (i64.store (i32.const 152) (i64.const 10000000))
    (call $check (call $tfd_settime (local.get $tfd) (i32.const 0) (i32.const 128) (i32.const 0)))
    (i64.store (i32.const 160) (i64.const ${USR1_BIT}))
    (call $check (call $signal_mask (i32.const ${SignalMaskHow.BLOCK}) (i32.const 160) (i32.const 0)))
    (local.set $sfd (call $signalfd (i32.const -1) (i32.const 160) (i32.const 0)))
    (call $check (call $kill (call $getpid) (i32.const ${Signal.SIGUSR1})))
    ;; Send all 3 fds in one SCM_RIGHTS batch at ptr 200.
    (i32.store (i32.const 200) (local.get $efd))
    (i32.store (i32.const 204) (local.get $tfd))
    (i32.store (i32.const 208) (local.get $sfd))
    (call $check (call $sendmsg (local.get $s0) (i32.const 96) (i32.const 1) (i32.const 0)
      (i32.const 0) (i32.const 0) (i32.const 200) (i32.const 3) (i32.const 220)))
    ;; Close all 3 original sender fds before receiving!
    (call $check (call $fd_close (local.get $efd)))
    (call $check (call $fd_close (local.get $tfd)))
    (call $check (call $fd_close (local.get $sfd)))
    ;; Receive all 3 fds into ptr 240, count at 264.
    (call $check (call $recvmsg (local.get $s1) (i32.const 98) (i32.const 1) (i32.const 0)
      (i32.const 0) (i32.const 0) (i32.const 240) (i32.const 3) (i32.const 256) (i32.const 260) (i32.const 264)))
    (i32.store (i32.const 512) (i32.load (i32.const 264)))
    ;; Read received eventfd, timerfd, signalfd.
    (i32.store (i32.const 516) (call $read_bytes (i32.load (i32.const 240)) (i32.const 520) (i32.const 8) (i32.const 64)))
    (i32.store (i32.const 528) (call $read_bytes (i32.load (i32.const 244)) (i32.const 536) (i32.const 8) (i32.const 64)))
    (i32.store (i32.const 544) (call $read_bytes (i32.load (i32.const 248)) (i32.const 1024) (i32.const 128) (i32.const 64)))
    (i32.store (i32.const 548) (i32.load (i32.const ${1024 + SignalfdSiginfoLayout.SIGNO})))
    (call $check (call $fd_close (i32.load (i32.const 240))))
    (call $check (call $fd_close (i32.load (i32.const 244))))
    (call $check (call $fd_close (i32.load (i32.const 248))))
    ;; Now send a narrowed (read-only) eventfd(7) over SCM_RIGHTS and close sender.
    (local.set $roEfd (call $eventfd (i32.const 7) (i32.const 0)))
    (call $check (call $fd_set_rights (local.get $roEfd) (i64.const ${RIGHT_FD_READ}) (i64.const 0)))
    (i32.store (i32.const 200) (local.get $roEfd))
    (call $check (call $sendmsg (local.get $s0) (i32.const 97) (i32.const 1) (i32.const 0)
      (i32.const 0) (i32.const 0) (i32.const 200) (i32.const 1) (i32.const 220)))
    (call $check (call $fd_close (local.get $roEfd)))
    (call $check (call $recvmsg (local.get $s1) (i32.const 98) (i32.const 1) (i32.const 0)
      (i32.const 0) (i32.const 0) (i32.const 240) (i32.const 1) (i32.const 256) (i32.const 260) (i32.const 264)))
    (i32.store (i32.const 552) (i32.load (i32.const 264)))
    (i64.store (i32.const 300) (i64.const 1))
    ;; Writing narrowed received eventfd must return ENOTCAPABLE; reading returns 7n.
    (i32.store (i32.const 556) (call $write_bytes (i32.load (i32.const 240)) (i32.const 300) (i32.const 8) (i32.const 64)))
    (i32.store (i32.const 560) (call $read_bytes (i32.load (i32.const 240)) (i32.const 568) (i32.const 8) (i32.const 64)))
    (call $check (call $fd_close (i32.load (i32.const 240))))
    (call $check (call $fd_close (local.get $s0)))
    (call $check (call $fd_close (local.get $s1)))
    (call $emit_stdout (i32.const 512) (i32.const 64))))`
}

function efaultIoEventFdsWat(): string {
  return `(module
  (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
  (import "wasi_snapshot_preview1" "poll_oneoff" (func $poll_oneoff (param i32 i32 i32 i32) (result i32)))
  (import "runtime_proc" "eventfd" (func $eventfd (param i32 i32) (result i32)))
  (import "runtime_proc" "timerfd_create" (func $tfd_create (param i32 i32) (result i32)))
  (import "runtime_proc" "timerfd_settime" (func $tfd_settime (param i32 i32 i32 i32) (result i32)))
  (import "runtime_proc" "signalfd" (func $signalfd (param i32 i32 i32) (result i32)))
  (import "runtime_proc" "signal_mask" (func $signal_mask (param i32 i32 i32) (result i32)))
  (import "runtime_proc" "getpid" (func $getpid (result i32)))
  (import "runtime_proc" "kill" (func $kill (param i32 i32) (result i32)))
  (memory (export "memory") 1)
  ${iovHelpersWat()}
  (func (export "_start")
    (local $efd i32)
    (local $tfd i32)
    (local $sfd i32)
    ;; 1. eventfd(9): bad nreadPtr (65535) must return EFAULT without consuming 9.
    (local.set $efd (call $eventfd (i32.const 9) (i32.const 0)))
    (i32.store (i32.const 512) (call $read_bytes (local.get $efd) (i32.const 128) (i32.const 8) (i32.const 65535)))
    (i32.store (i32.const 516) (call $read_bytes (local.get $efd) (i32.const 520) (i32.const 8) (i32.const 64)))
    (drop (call $fd_close (local.get $efd)))
    ;; 2. eventfd(9): bad nwrittenPtr (65535) must return EFAULT without adding 5.
    (local.set $efd (call $eventfd (i32.const 9) (i32.const 0)))
    (i64.store (i32.const 128) (i64.const 5))
    (i32.store (i32.const 528) (call $write_bytes (local.get $efd) (i32.const 128) (i32.const 8) (i32.const 65535)))
    (i32.store (i32.const 532) (call $read_bytes (local.get $efd) (i32.const 536) (i32.const 8) (i32.const 64)))
    (drop (call $fd_close (local.get $efd)))
    ;; 3. eventfd(9): out-of-bounds iovec buffer (65532, len=8) must return EFAULT without consuming 9.
    (local.set $efd (call $eventfd (i32.const 9) (i32.const 0)))
    (i32.store (i32.const 544) (call $read_bytes (local.get $efd) (i32.const 65532) (i32.const 8) (i32.const 64)))
    (drop (call $read_bytes (local.get $efd) (i32.const 552) (i32.const 8) (i32.const 64)))
    (drop (call $fd_close (local.get $efd)))
    ;; 4. timerfd: wait until expired via poll_oneoff, bad nreadPtr -> EFAULT, valid read -> >=1.
    (local.set $tfd (call $tfd_create (i32.const ${TimerfdClockId.MONOTONIC}) (i32.const 0)))
    (i64.store (i32.const 128) (i64.const 0))
    (i64.store (i32.const 136) (i64.const 0))
    (i64.store (i32.const 144) (i64.const 0))
    (i64.store (i32.const 152) (i64.const 10000000))
    (drop (call $tfd_settime (local.get $tfd) (i32.const 0) (i32.const 128) (i32.const 0)))
    (i64.store (i32.const 256) (i64.const 1))
    (i32.store8 (i32.const 264) (i32.const 1))
    (i32.store (i32.const 272) (local.get $tfd))
    (drop (call $poll_oneoff (i32.const 256) (i32.const 320) (i32.const 1) (i32.const 68)))
    (i32.store (i32.const 560) (call $read_bytes (local.get $tfd) (i32.const 224) (i32.const 8) (i32.const 65535)))
    (i32.store (i32.const 564) (call $read_bytes (local.get $tfd) (i32.const 568) (i32.const 8) (i32.const 64)))
    (drop (call $fd_close (local.get $tfd)))
    ;; 5. signalfd: SIGUSR1 pending, bad nreadPtr -> EFAULT, valid read -> SIGUSR1 preserved!
    (i64.store (i32.const 160) (i64.const ${USR1_BIT}))
    (drop (call $signal_mask (i32.const ${SignalMaskHow.BLOCK}) (i32.const 160) (i32.const 0)))
    (local.set $sfd (call $signalfd (i32.const -1) (i32.const 160) (i32.const 0)))
    (drop (call $kill (call $getpid) (i32.const ${Signal.SIGUSR1})))
    (i32.store (i32.const 576) (call $read_bytes (local.get $sfd) (i32.const 1024) (i32.const 128) (i32.const 65535)))
    (i32.store (i32.const 580) (call $read_bytes (local.get $sfd) (i32.const 1024) (i32.const 128) (i32.const 64)))
    (i32.store (i32.const 584) (i32.load (i32.const ${1024 + SignalfdSiginfoLayout.SIGNO})))
    (drop (call $fd_close (local.get $sfd)))
    (call $emit_stdout (i32.const 512) (i32.const 76))))`
}

export interface S2GuestBinaries {
  readonly eventfd: Uint8Array
  readonly timerfd: Uint8Array
  readonly signalfd: Uint8Array
  readonly execParent: Uint8Array
  readonly execChild: Uint8Array
  readonly forkSignalfd: Uint8Array
  readonly scmRights: Uint8Array
  readonly efaultIo: Uint8Array
}

async function compileWabt(name: string, wat: string): Promise<Uint8Array> {
  const api = await wabt()
  const mod = api.parseWat(name, wat)
  try {
    return new Uint8Array(mod.toBinary({}).buffer)
  } finally {
    mod.destroy()
  }
}

export async function buildS2EventFdsGuests(): Promise<S2GuestBinaries> {
  const execJson = JSON.stringify({
    executable: S2_GUEST_PATHS.EXEC_CHILD,
    argv: [S2_GUEST_PATHS.EXEC_CHILD],
    env: {},
    cwd: "/",
    fds: [],
    exactDescriptors: true,
  })
  const [eventfd, timerfd, signalfd, execParent, execChild, forkSignalfd, scmRights, efaultIo] =
    await Promise.all([
      compileWabt("s2-eventfd.wat", eventfdGuestWat()),
      compileWabt("s2-timerfd.wat", timerfdGuestWat()),
      compileWabt("s2-signalfd.wat", signalfdGuestWat()),
      compileWabt("s2-exec-parent.wat", execParentWat(execJson)),
      compileWabt("s2-exec-child.wat", execZeroImportChildWat(4, 5, 6)),
      compileWabt("s2-fork-signalfd.wat", forkSignalfdWat()),
      compileWabt("s2-scm-rights.wat", scmRightsEventFdsWat()),
      compileWabt("s2-efault-io.wat", efaultIoEventFdsWat()),
    ])
  return { eventfd, timerfd, signalfd, execParent, execChild, forkSignalfd, scmRights, efaultIo }
}
