import wabt from "wabt"
import {
  CLOCK_MONOTONIC,
  EVENTTYPE_FD_RDHUP,
  EVENTTYPE_FD_READ,
} from "../../core/wasi/constants.js"
import {
  EpollCreateFlag,
  EpollCtlOp,
  EpollEventFlag,
  EventfdFlag,
  SignalfdFlag,
} from "../../core/wasi/event-fd-constants.js"
import { SignalMaskHow } from "../../proc/signals.js"
import { Signal } from "../../proc/types.js"
import { S3_GUEST_PATHS } from "./s3-epoll-check.js"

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

function encodeWatData(str: string): { readonly hex: string; readonly len: number } {
  const bytes = new TextEncoder().encode(str)
  const hex = Array.from(bytes, (b) => `\\${b.toString(16).padStart(2, "0")}`).join("")
  return { hex, len: bytes.byteLength }
}

function pollrdhupGuestWat(): string {
  return `(module
  (import "runtime_net" "socketpair" (func $socketpair (param i32 i32 i32 i32) (result i32)))
  (import "runtime_net" "socket" (func $socket (param i32 i32 i32 i32) (result i32)))
  (import "runtime_net" "shutdown" (func $shutdown (param i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
  (import "wasi_snapshot_preview1" "poll_oneoff" (func $poll_oneoff (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
  (import "runtime_proc" "epoll_create1" (func $epoll_create1 (param i32) (result i32)))
  (import "runtime_proc" "epoll_ctl" (func $epoll_ctl (param i32 i32 i32 i32) (result i32)))
  (import "runtime_proc" "epoll_pwait" (func $epoll_pwait (param i32 i32 i32 i64 i32 i32) (result i32)))
  (memory (export "memory") 1)
  (data (i32.const 96) "abcd")
  ${iovHelpersWat()}
  (func $check (param $err i32)
    (if (local.get $err) (then (call $proc_exit (local.get $err)))))
  (func (export "_start")
    (local $s0 i32)
    (local $s1 i32)
    (local $dgram i32)
    (local $epfd i32)
    ;; Unix stream socketpair (AF_UNIX=3, SOCK_STREAM=1, 0)
    (call $check (call $socketpair (i32.const 3) (i32.const 1) (i32.const 0) (i32.const 104)))
    (local.set $s0 (i32.load (i32.const 104)))
    (local.set $s1 (i32.load (i32.const 108)))
    ;; Write 4 bytes into s1 so s0 has unread bytes BEFORE peer FIN
    (call $check (call $write_bytes (local.get $s1) (i32.const 96) (i32.const 4) (i32.const 64)))
    ;; Sub 0: CLOCK(MONOTONIC, 0ns), userdata=100; Sub 1: FD_RDHUP(s0), userdata=200
    (i64.store (i32.const 128) (i64.const 100))
    (i32.store8 (i32.const 136) (i32.const 0))
    (i32.store (i32.const 144) (i32.const ${CLOCK_MONOTONIC}))
    (i64.store (i32.const 152) (i64.const 0))
    (i64.store (i32.const 160) (i64.const 0))
    (i32.store16 (i32.const 168) (i32.const 0))
    (i64.store (i32.const 176) (i64.const 200))
    (i32.store8 (i32.const 184) (i32.const ${EVENTTYPE_FD_RDHUP}))
    (i32.store (i32.const 192) (local.get $s0))
    (call $check (call $poll_oneoff (i32.const 128) (i32.const 256) (i32.const 2) (i32.const 68)))
    (i32.store (i32.const 512) (i32.load (i32.const 68)))
    (i32.store (i32.const 516) (i32.wrap_i64 (i64.load (i32.const 256))))
    ;; Peer FIN: shutdown(s1, SHUT_WR=2)
    (call $check (call $shutdown (local.get $s1) (i32.const 2)))
    ;; FD_RDHUP(s0) now fires with REVENTS | RDHUP
    (i64.store (i32.const 128) (i64.const 300))
    (i32.store8 (i32.const 136) (i32.const ${EVENTTYPE_FD_RDHUP}))
    (i32.store (i32.const 144) (local.get $s0))
    (call $check (call $poll_oneoff (i32.const 128) (i32.const 256) (i32.const 1) (i32.const 68)))
    (i32.store (i32.const 520) (i32.load (i32.const 68)))
    (i32.store (i32.const 524) (i32.load16_u (i32.const 280)))
    ;; FD_READ(s0) reuse also carries EVENTRWFLAGS_RDHUP
    (i32.store8 (i32.const 136) (i32.const ${EVENTTYPE_FD_READ}))
    (call $check (call $poll_oneoff (i32.const 128) (i32.const 256) (i32.const 1) (i32.const 68)))
    (i32.store (i32.const 528) (i32.load16_u (i32.const 280)))
    ;; Datagram socket (AF_INET=1, SOCK_DGRAM=2, 0): FD_RDHUP never fires (clock only -> 1)
    (call $check (call $socket (i32.const 1) (i32.const 2) (i32.const 0) (i32.const 112)))
    (local.set $dgram (i32.load (i32.const 112)))
    (i64.store (i32.const 128) (i64.const 400))
    (i32.store8 (i32.const 136) (i32.const 0))
    (i32.store (i32.const 144) (i32.const ${CLOCK_MONOTONIC}))
    (i64.store (i32.const 152) (i64.const 0))
    (i64.store (i32.const 160) (i64.const 0))
    (i32.store16 (i32.const 168) (i32.const 0))
    (i64.store (i32.const 176) (i64.const 401))
    (i32.store8 (i32.const 184) (i32.const ${EVENTTYPE_FD_RDHUP}))
    (i32.store (i32.const 192) (local.get $dgram))
    (call $check (call $poll_oneoff (i32.const 128) (i32.const 256) (i32.const 2) (i32.const 68)))
    (i32.store (i32.const 532) (i32.load (i32.const 68)))
    ;; Local shutdown(s1, SHUT_RD=1) reports EPOLLRDHUP in epoll_pwait
    (local.set $epfd (call $epoll_create1 (i32.const 0)))
    (i32.store (i32.const 200) (i32.const ${EpollEventFlag.EPOLLRDHUP}))
    (i64.store (i32.const 208) (i64.const 999))
    (call $check (call $epoll_ctl (local.get $epfd) (i32.const ${EpollCtlOp.ADD}) (local.get $s1) (i32.const 200)))
    (call $check (call $shutdown (local.get $s1) (i32.const 1)))
    (call $check (call $epoll_pwait (local.get $epfd) (i32.const 320) (i32.const 4) (i64.const 0) (i32.const 0) (i32.const 72)))
    (i32.store (i32.const 536) (i32.load (i32.const 72)))
    (i32.store (i32.const 540) (i32.load (i32.const 320)))
    (drop (call $fd_close (local.get $epfd)))
    (drop (call $fd_close (local.get $dgram)))
    (drop (call $fd_close (local.get $s0)))
    (drop (call $fd_close (local.get $s1)))
    (call $emit_stdout (i32.const 512) (i32.const 32))))`
}

function epollCoreGuestWat(): string {
  const filePath = encodeWatData("s3-reg-file")
  const procPath = encodeWatData("proc/self/fd/4")
  const expectedLabel = encodeWatData("anon_inode:[eventpoll]")
  return `(module
  (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
  (import "wasi_snapshot_preview1" "path_open" (func $path_open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "path_readlink" (func $path_readlink (param i32 i32 i32 i32 i32 i32) (result i32)))
  (import "runtime_proc" "eventfd" (func $eventfd (param i32 i32) (result i32)))
  (import "runtime_proc" "epoll_create1" (func $epoll_create1 (param i32) (result i32)))
  (import "runtime_proc" "epoll_ctl" (func $epoll_ctl (param i32 i32 i32 i32) (result i32)))
  (import "runtime_proc" "epoll_pwait" (func $epoll_pwait (param i32 i32 i32 i64 i32 i32) (result i32)))
  (memory (export "memory") 2)
  (data (i32.const 2048) "${filePath.hex}")
  (data (i32.const 2080) "${procPath.hex}")
  (data (i32.const 2112) "${expectedLabel.hex}")
  ${iovHelpersWat()}
  (func (export "_start")
    (local $ep0 i32)
    (local $ep1 i32)
    (local $ep2 i32)
    (local $ep3 i32)
    (local $ep4 i32)
    (local $ep5 i32)
    (local $regFd i32)
    (local $semFd i32)
    (local $ltA i32)
    (local $ltB i32)
    (local $etC i32)
    (local $epFair i32)
    (local $i i32)
    (local $match i32)
    ;; 0: epoll_create1 bad flag -> -EINVAL
    (i32.store (i32.const 512) (call $epoll_create1 (i32.const 16)))
    ;; Create ep0 (becomes fd 4 because 0..2 stdio, 3 root preopen)
    (local.set $ep0 (call $epoll_create1 (i32.const ${EpollCreateFlag.CLOEXEC})))
    ;; 4, 8: direct read/write on epfd -> EINVAL
    (i32.store (i32.const 516) (call $read_bytes (local.get $ep0) (i32.const 128) (i32.const 8) (i32.const 64)))
    (i32.store (i32.const 520) (call $write_bytes (local.get $ep0) (i32.const 128) (i32.const 8) (i32.const 64)))
    ;; 12: epoll_ctl null eventPtr -> -EFAULT
    (i32.store (i32.const 524) (call $epoll_ctl (local.get $ep0) (i32.const ${EpollCtlOp.ADD}) (local.get $ep0) (i32.const 0)))
    ;; 16: epoll_ctl bad fd -> -EBADF
    (i32.store (i32.const 200) (i32.const ${EpollEventFlag.EPOLLIN}))
    (i64.store (i32.const 208) (i64.const 1))
    (i32.store (i32.const 528) (call $epoll_ctl (local.get $ep0) (i32.const ${EpollCtlOp.ADD}) (i32.const 99) (i32.const 200)))
    ;; 20: open regular file -> epoll_ctl -> -EPERM
    (drop (call $path_open (i32.const 3) (i32.const 0) (i32.const 2048) (i32.const ${filePath.len}) (i32.const 1)
      (i64.const -1) (i64.const -1) (i32.const 0) (i32.const 100)))
    (local.set $regFd (i32.load (i32.const 100)))
    (i32.store (i32.const 532) (call $epoll_ctl (local.get $ep0) (i32.const ${EpollCtlOp.ADD}) (local.get $regFd) (i32.const 200)))
    (drop (call $fd_close (local.get $regFd)))
    ;; 24: self-add -> -EINVAL
    (i32.store (i32.const 536) (call $epoll_ctl (local.get $ep0) (i32.const ${EpollCtlOp.ADD}) (local.get $ep0) (i32.const 200)))
    ;; 28: bad op -> -EINVAL
    (local.set $semFd (call $eventfd (i32.const 2) (i32.const ${EventfdFlag.SEMAPHORE | EventfdFlag.NONBLOCK})))
    (i32.store (i32.const 540) (call $epoll_ctl (local.get $ep0) (i32.const 99) (local.get $semFd) (i32.const 200)))
    ;; 32: EPOLLEXCLUSIVE | EPOLLONESHOT -> -EINVAL
    (i32.store (i32.const 200) (i32.const ${EpollEventFlag.EPOLLIN | EpollEventFlag.EPOLLEXCLUSIVE | EpollEventFlag.EPOLLONESHOT}))
    (i32.store (i32.const 544) (call $epoll_ctl (local.get $ep0) (i32.const ${EpollCtlOp.ADD}) (local.get $semFd) (i32.const 200)))
    ;; Add semFd with EPOLLIN | EPOLLET -> duplicate EEXIST -> absent DEL ENOENT (on unregistered ep1)
    (i32.store (i32.const 200) (i32.const ${EpollEventFlag.EPOLLIN | EpollEventFlag.EPOLLET | 0}))
    (i64.store (i32.const 208) (i64.const 42))
    (drop (call $epoll_ctl (local.get $ep0) (i32.const ${EpollCtlOp.ADD}) (local.get $semFd) (i32.const 200)))
    (i32.store (i32.const 548) (call $epoll_ctl (local.get $ep0) (i32.const ${EpollCtlOp.ADD}) (local.get $semFd) (i32.const 200)))
    (local.set $ep1 (call $epoll_create1 (i32.const 0)))
    (i32.store (i32.const 552) (call $epoll_ctl (local.get $ep0) (i32.const ${EpollCtlOp.DEL}) (local.get $ep1) (i32.const 0)))
    ;; EFD_SEMAPHORE count-2 read(1) does NOT retrigger EPOLLIN|EPOLLET
    (drop (call $epoll_pwait (local.get $ep0) (i32.const 320) (i32.const 4) (i64.const 0) (i32.const 0) (i32.const 72)))
    (i32.store (i32.const 560) (i32.load (i32.const 72)))
    (drop (call $read_bytes (local.get $semFd) (i32.const 128) (i32.const 8) (i32.const 64)))
    (drop (call $epoll_pwait (local.get $ep0) (i32.const 320) (i32.const 4) (i64.const 0) (i32.const 0) (i32.const 72)))
    (i32.store (i32.const 564) (i32.load (i32.const 72)))
    ;; Build 5-level nested epoll chain: ep1 -> ep2 -> ep3 -> ep4 -> ep0; ep5 -> ep1 hits -ELOOP!
    (local.set $ep2 (call $epoll_create1 (i32.const 0)))
    (local.set $ep3 (call $epoll_create1 (i32.const 0)))
    (local.set $ep4 (call $epoll_create1 (i32.const 0)))
    (local.set $ep5 (call $epoll_create1 (i32.const 0)))
    (i32.store (i32.const 200) (i32.const ${EpollEventFlag.EPOLLIN}))
    (i64.store (i32.const 208) (i64.const 777))
    (drop (call $epoll_ctl (local.get $ep4) (i32.const ${EpollCtlOp.ADD}) (local.get $ep0) (i32.const 200)))
    (drop (call $epoll_ctl (local.get $ep3) (i32.const ${EpollCtlOp.ADD}) (local.get $ep4) (i32.const 200)))
    (drop (call $epoll_ctl (local.get $ep2) (i32.const ${EpollCtlOp.ADD}) (local.get $ep3) (i32.const 200)))
    (drop (call $epoll_ctl (local.get $ep1) (i32.const ${EpollCtlOp.ADD}) (local.get $ep2) (i32.const 200)))
    (i32.store (i32.const 556) (call $epoll_ctl (local.get $ep5) (i32.const ${EpollCtlOp.ADD}) (local.get $ep1) (i32.const 200)))
    ;; Write to semFd -> 5-level nested ep1 reports ready count 1!
    (i64.store (i32.const 128) (i64.const 1))
    (drop (call $write_bytes (local.get $semFd) (i32.const 128) (i32.const 8) (i32.const 64)))
    (drop (call $epoll_pwait (local.get $ep1) (i32.const 320) (i32.const 4) (i64.const 0) (i32.const 0) (i32.const 72)))
    (i32.store (i32.const 600) (i32.load (i32.const 72)))
    ;; LT+ET maxevents=1 round-robin fairness: [1, 2, 3, 1, 2]
    (local.set $epFair (call $epoll_create1 (i32.const 0)))
    (local.set $ltA (call $eventfd (i32.const 1) (i32.const 0)))
    (local.set $ltB (call $eventfd (i32.const 1) (i32.const 0)))
    (local.set $etC (call $eventfd (i32.const 1) (i32.const 0)))
    (i32.store (i32.const 200) (i32.const ${EpollEventFlag.EPOLLIN}))
    (i64.store (i32.const 208) (i64.const 1))
    (drop (call $epoll_ctl (local.get $epFair) (i32.const ${EpollCtlOp.ADD}) (local.get $ltA) (i32.const 200)))
    (i64.store (i32.const 208) (i64.const 2))
    (drop (call $epoll_ctl (local.get $epFair) (i32.const ${EpollCtlOp.ADD}) (local.get $ltB) (i32.const 200)))
    (i32.store (i32.const 200) (i32.const ${EpollEventFlag.EPOLLIN | EpollEventFlag.EPOLLET | 0}))
    (i64.store (i32.const 208) (i64.const 3))
    (drop (call $epoll_ctl (local.get $epFair) (i32.const ${EpollCtlOp.ADD}) (local.get $etC) (i32.const 200)))
    (local.set $i (i32.const 0))
    (loop $rr
      (drop (call $epoll_pwait (local.get $epFair) (i32.const 320) (i32.const 1) (i64.const 0) (i32.const 0) (i32.const 72)))
      (i32.store (i32.add (i32.const 568) (i32.mul (local.get $i) (i32.const 4)))
        (i32.wrap_i64 (i64.load (i32.const 328))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br_if $rr (i32.lt_u (local.get $i) (i32.const 5))))
    ;; Large valid maxevents (5000 > EPOLL_MAX_ITEMS_PER_INSTANCE=4096) with 1 ready item
    (i32.store (i32.const 588) (call $epoll_pwait (local.get $ep1) (i32.const 320) (i32.const 5000) (i64.const 0) (i32.const 0) (i32.const 72)))
    (i32.store (i32.const 592) (i32.load (i32.const 72)))
    ;; epoll_pwait null eventsPtr -> -EFAULT
    (i32.store (i32.const 596) (call $epoll_pwait (local.get $ep1) (i32.const 0) (i32.const 4) (i64.const 0) (i32.const 0) (i32.const 72)))
    ;; Readlink /proc/self/fd/4 and verify exact match with "anon_inode:[eventpoll]"
    (local.set $match (i32.const 0))
    (if (i32.eqz (call $path_readlink (i32.const 3) (i32.const 2080) (i32.const ${procPath.len}) (i32.const 2200) (i32.const 64) (i32.const 76)))
      (then
        (if (i32.eq (i32.load (i32.const 76)) (i32.const ${expectedLabel.len}))
          (then
            (local.set $match (i32.const 1))
            (local.set $i (i32.const 0))
            (loop $cmp
              (if (i32.ne (i32.load8_u (i32.add (i32.const 2200) (local.get $i)))
                          (i32.load8_u (i32.add (i32.const 2112) (local.get $i))))
                (then (local.set $match (i32.const 0))))
              (local.set $i (i32.add (local.get $i) (i32.const 1)))
              (br_if $cmp (i32.lt_u (local.get $i) (i32.const ${expectedLabel.len}))))))))
    (i32.store (i32.const 604) (local.get $match))
    (drop (call $fd_close (local.get $ltA)))
    (drop (call $fd_close (local.get $ltB)))
    (drop (call $fd_close (local.get $etC)))
    (drop (call $fd_close (local.get $epFair)))
    (drop (call $fd_close (local.get $ep5)))
    (drop (call $fd_close (local.get $ep4)))
    (drop (call $fd_close (local.get $ep3)))
    (drop (call $fd_close (local.get $ep2)))
    (drop (call $fd_close (local.get $ep1)))
    (drop (call $fd_close (local.get $semFd)))
    (drop (call $fd_close (local.get $ep0)))
    (call $emit_stdout (i32.const 512) (i32.const 96))))`
}

function execTriggerWat(): string {
  return `(module
  (import "runtime_net" "shutdown" (func $shutdown (param i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
  (import "runtime_proc" "clock_nanosleep" (func $nanosleep (param i32 i32 i32 i32) (result i32)))
  (memory (export "memory") 1)
  (data (i32.const 96) "x\\0a")
  (func (export "_start")
    ;; Inherited exact fds: 4=sockWatch, 5=sockPeer, 6=pipeRead, 7=pipeWrite, 8=ttyMaster, 9=ttySlave.
    ;; Close the ends owned by the exec receiver so only trigger holds pipeWrite & ttyMaster!
    (drop (call $fd_close (i32.const 6)))
    (drop (call $fd_close (i32.const 9)))
    ;; Sleep 30ms so epoll-only exec child is already parked in blocking epoll_pwait(-1).
    (i64.store (i32.const 128) (i64.const 0))
    (i64.store (i32.const 136) (i64.const 30000000))
    (drop (call $nanosleep (i32.const ${CLOCK_MONOTONIC}) (i32.const 0) (i32.const 128) (i32.const 0)))
    ;; 1. Local shutdown(SHUT_RD=1) on sockWatch while sockPeer (5) stays open!
    (drop (call $shutdown (i32.const 4) (i32.const 1)))
    ;; 2. Close foreign pipeWrite (7) -> wakes pipeRead (6) with EPOLLHUP!
    (drop (call $fd_close (i32.const 7)))
    ;; 3. Write x+LF to ttyMaster (8) -> wakes ttySlave (9) with EPOLLIN!
    (i32.store (i32.const 16) (i32.const 96))
    (i32.store (i32.const 20) (i32.const 2))
    (drop (call $fd_write (i32.const 8) (i32.const 16) (i32.const 1) (i32.const 32)))
    ;; Hold sockPeer & ttyMaster briefly so receiver finishes reading cleanly.
    (i64.store (i32.const 128) (i64.const 0))
    (i64.store (i32.const 136) (i64.const 80000000))
    (drop (call $nanosleep (i32.const ${CLOCK_MONOTONIC}) (i32.const 0) (i32.const 128) (i32.const 0)))
    (drop (call $fd_close (i32.const 8)))
    (drop (call $fd_close (i32.const 5)))
    (drop (call $fd_close (i32.const 4)))))`
}

function execParentWat(spawnJson: string, execJson: string): string {
  const sp = encodeWatData(spawnJson)
  const ex = encodeWatData(execJson)
  return `(module
  (import "runtime_net" "socketpair" (func $socketpair (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
  (import "runtime_proc" "pipe2" (func $pipe2 (param i32 i32) (result i32)))
  (import "runtime_proc" "tty_openpt" (func $tty_openpt (param i32 i32) (result i32)))
  (import "runtime_proc" "tty_open_peer" (func $tty_open_peer (param i32 i32 i32) (result i32)))
  (import "runtime_proc" "tty_ioctl" (func $tty_ioctl (param i32 i32 i32) (result i32)))
  (import "runtime_proc" "spawn" (func $spawn (param i32 i32) (result i32)))
  (import "runtime_proc" "exec" (func $exec (param i32 i32) (result i32)))
  (memory (export "memory") 1)
  (data (i32.const 1024) "${sp.hex}")
  (data (i32.const 2048) "${ex.hex}")
  (func $check (param $err i32)
    (if (local.get $err) (then (call $proc_exit (local.get $err)))))
  (func (export "_start")
    ;; FDs allocated in exact order after 0,1,2,3:
    ;; 4=sockWatch, 5=sockPeer, 6=pipeRead, 7=pipeWrite, 8=ttyMaster, 9=ttySlave.
    (call $check (call $socketpair (i32.const 3) (i32.const 1) (i32.const 0) (i32.const 100)))
    (call $check (call $pipe2 (i32.const 108) (i32.const 0)))
    (call $check (call $tty_openpt (i32.const 0) (i32.const 116)))
    ;; Unlock PTY master (TIOCSPTLCK = 0x40045431, arg = 0) before opening slave peer!
    (i32.store (i32.const 124) (i32.const 0))
    (call $check (call $tty_ioctl (i32.load (i32.const 116)) (i32.const 0x40045431) (i32.const 124)))
    (call $check (call $tty_open_peer (i32.load (i32.const 116)) (i32.const 0) (i32.const 120)))
    ;; Spawn trigger inheriting exact fds 4..9.
    (if (i32.lt_s (call $spawn (i32.const 1024) (i32.const ${sp.len})) (i32.const 0))
      (then (call $proc_exit (i32.const 90))))
    ;; Close pipeWrite (7) and ttyMaster (8) before exec so trigger is sole holder!
    (drop (call $fd_close (i32.const 7)))
    (drop (call $fd_close (i32.const 8)))
    ;; Exec into epoll-only receiver (ZERO runtime_net imports!).
    (drop (call $exec (i32.const 2048) (i32.const ${ex.len})))))`
}

function execEpollOnlyChildWat(): string {
  // ZERO runtime_net imports! Watches inherited socket (4), pipe (6), and TTY slave (9).
  return `(module
  (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
  (import "runtime_proc" "epoll_create1" (func $epoll_create1 (param i32) (result i32)))
  (import "runtime_proc" "epoll_ctl" (func $epoll_ctl (param i32 i32 i32 i32) (result i32)))
  (import "runtime_proc" "epoll_pwait" (func $epoll_pwait (param i32 i32 i32 i64 i32 i32) (result i32)))
  (memory (export "memory") 1)
  ${iovHelpersWat()}
  (func $check (param $err i32)
    (if (local.get $err) (then (call $proc_exit (local.get $err)))))
  (func (export "_start")
    (local $epfd i32)
    (local $seen i32)
    (local $count i32)
    (local $i i32)
    (local $tag i32)
    (local $ev i32)
    (local.set $epfd (call $epoll_create1 (i32.const 0)))
    ;; Register sockWatch (4) for EPOLLRDHUP (tag=1)
    (i32.store (i32.const 200) (i32.const ${EpollEventFlag.EPOLLRDHUP}))
    (i64.store (i32.const 208) (i64.const 1))
    (call $check (call $epoll_ctl (local.get $epfd) (i32.const ${EpollCtlOp.ADD}) (i32.const 4) (i32.const 200)))
    ;; Register pipeRead (6) for EPOLLIN (tag=2, wakes with EPOLLHUP on foreign writer close)
    (i32.store (i32.const 200) (i32.const ${EpollEventFlag.EPOLLIN}))
    (i64.store (i32.const 208) (i64.const 2))
    (call $check (call $epoll_ctl (local.get $epfd) (i32.const ${EpollCtlOp.ADD}) (i32.const 6) (i32.const 200)))
    ;; Register ttySlave (9) for EPOLLIN (tag=4, wakes with EPOLLIN on TTY master input)
    (i32.store (i32.const 200) (i32.const ${EpollEventFlag.EPOLLIN}))
    (i64.store (i32.const 208) (i64.const 4))
    (call $check (call $epoll_ctl (local.get $epfd) (i32.const ${EpollCtlOp.ADD}) (i32.const 9) (i32.const 200)))
    ;; Blocking epoll_pwait(-1) until all 3 sources wake!
    (loop $wait
      (call $check (call $epoll_pwait (local.get $epfd) (i32.const 320) (i32.const 4) (i64.const -1) (i32.const 0) (i32.const 72)))
      (local.set $count (i32.load (i32.const 72)))
      (local.set $i (i32.const 0))
      (loop $each
        (if (i32.lt_u (local.get $i) (local.get $count))
          (then
            (local.set $ev (i32.load (i32.add (i32.const 320) (i32.mul (local.get $i) (i32.const 16)))))
            (local.set $tag (i32.wrap_i64 (i64.load (i32.add (i32.const 328) (i32.mul (local.get $i) (i32.const 16))))))
            (if (i32.eq (local.get $tag) (i32.const 1))
              (then
                (local.set $seen (i32.or (local.get $seen) (i32.const 1)))
                (i32.store (i32.const 516) (local.get $ev))
                (drop (call $epoll_ctl (local.get $epfd) (i32.const ${EpollCtlOp.DEL}) (i32.const 4) (i32.const 0)))))
            (if (i32.eq (local.get $tag) (i32.const 2))
              (then
                (local.set $seen (i32.or (local.get $seen) (i32.const 2)))
                (i32.store (i32.const 520) (local.get $ev))
                (drop (call $epoll_ctl (local.get $epfd) (i32.const ${EpollCtlOp.DEL}) (i32.const 6) (i32.const 0)))))
            (if (i32.eq (local.get $tag) (i32.const 4))
              (then
                (local.set $seen (i32.or (local.get $seen) (i32.const 4)))
                (i32.store (i32.const 524) (local.get $ev))
                (drop (call $epoll_ctl (local.get $epfd) (i32.const ${EpollCtlOp.DEL}) (i32.const 9) (i32.const 0)))))
            (local.set $i (i32.add (local.get $i) (i32.const 1)))
            (br $each))))
      (br_if $wait (i32.ne (local.get $seen) (i32.const 7))))
    (i32.store (i32.const 512) (local.get $seen))
    (drop (call $fd_close (local.get $epfd)))
    (call $emit_stdout (i32.const 512) (i32.const 16))))`
}

function scmRightsEpollWat(): string {
  return `(module
  (import "runtime_net" "socketpair" (func $socketpair (param i32 i32 i32 i32) (result i32)))
  (import "runtime_net" "sendmsg" (func $sendmsg (param i32 i32 i32 i32 i32 i32 i32 i32 i32) (result i32)))
  (import "runtime_net" "recvmsg" (func $recvmsg (param i32 i32 i32 i32 i32 i32 i32 i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
  (import "wasi_snapshot_preview1" "poll_oneoff" (func $poll_oneoff (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
  (import "runtime_proc" "eventfd" (func $eventfd (param i32 i32) (result i32)))
  (import "runtime_proc" "epoll_create1" (func $epoll_create1 (param i32) (result i32)))
  (import "runtime_proc" "epoll_ctl" (func $epoll_ctl (param i32 i32 i32 i32) (result i32)))
  (import "runtime_proc" "epoll_pwait" (func $epoll_pwait (param i32 i32 i32 i64 i32 i32) (result i32)))
  (memory (export "memory") 1)
  (data (i32.const 96) "x")
  ${iovHelpersWat()}
  (func $check (param $err i32)
    (if (local.get $err) (then (call $proc_exit (local.get $err)))))
  (func (export "_start")
    (local $s0 i32)
    (local $s1 i32)
    (local $efd i32)
    (local $epfd i32)
    (local $recvEp i32)
    (call $check (call $socketpair (i32.const 3) (i32.const 1) (i32.const 0) (i32.const 100)))
    (local.set $s0 (i32.load (i32.const 100)))
    (local.set $s1 (i32.load (i32.const 104)))
    (local.set $efd (call $eventfd (i32.const 5) (i32.const 0)))
    (local.set $epfd (call $epoll_create1 (i32.const 0)))
    (i32.store (i32.const 200) (i32.const ${EpollEventFlag.EPOLLIN | EpollEventFlag.EPOLLET | 0}))
    (i64.store (i32.const 208) (i64.const 123))
    (call $check (call $epoll_ctl (local.get $epfd) (i32.const ${EpollCtlOp.ADD}) (local.get $efd) (i32.const 200)))
    ;; Send epfd over SCM_RIGHTS and close sender epfd immediately!
    (i32.store (i32.const 220) (local.get $epfd))
    (call $check (call $sendmsg (local.get $s0) (i32.const 96) (i32.const 1) (i32.const 0)
      (i32.const 0) (i32.const 0) (i32.const 220) (i32.const 1) (i32.const 228)))
    (call $check (call $fd_close (local.get $epfd)))
    (call $check (call $recvmsg (local.get $s1) (i32.const 98) (i32.const 1) (i32.const 0)
      (i32.const 0) (i32.const 0) (i32.const 240) (i32.const 1) (i32.const 256) (i32.const 260) (i32.const 264)))
    (i32.store (i32.const 512) (i32.load (i32.const 264)))
    (local.set $recvEp (i32.load (i32.const 240)))
    ;; Non-consuming poll_oneoff(FD_READ, recvEp) reports ready WITHOUT consuming EPOLLET!
    (i64.store (i32.const 280) (i64.const 55))
    (i32.store8 (i32.const 288) (i32.const ${EVENTTYPE_FD_READ}))
    (i32.store (i32.const 296) (local.get $recvEp))
    (i32.store (i32.const 516) (call $poll_oneoff (i32.const 280) (i32.const 340) (i32.const 1) (i32.const 68)))
    (i32.store (i32.const 520) (i32.load (i32.const 68)))
    ;; Subsequent epoll_pwait(recvEp, 0) STILL delivers the unconsumed EPOLLET event!
    (i32.store (i32.const 524) (call $epoll_pwait (local.get $recvEp) (i32.const 400) (i32.const 4) (i64.const 0) (i32.const 0) (i32.const 72)))
    (i32.store (i32.const 528) (i32.load (i32.const 72)))
    (drop (call $fd_close (local.get $recvEp)))
    (drop (call $fd_close (local.get $efd)))
    (drop (call $fd_close (local.get $s0)))
    (drop (call $fd_close (local.get $s1)))
    (call $emit_stdout (i32.const 512) (i32.const 20))))`
}

function signalfdForkEpollWat(): string {
  return `(module
  (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
  (import "runtime_proc" "fork_begin" (func $fork_begin (result i32)))
  (import "runtime_proc" "fork_exit" (func $fork_exit (param i32) (result i32)))
  (import "runtime_proc" "fork_restore" (func $fork_restore (result i32)))
  (import "runtime_proc" "getpid" (func $getpid (result i32)))
  (import "runtime_proc" "kill" (func $kill (param i32 i32) (result i32)))
  (import "runtime_proc" "signal_mask" (func $signal_mask (param i32 i32 i32) (result i32)))
  (import "runtime_proc" "signalfd" (func $signalfd (param i32 i32 i32) (result i32)))
  (import "runtime_proc" "epoll_create1" (func $epoll_create1 (param i32) (result i32)))
  (import "runtime_proc" "epoll_ctl" (func $epoll_ctl (param i32 i32 i32 i32) (result i32)))
  (import "runtime_proc" "epoll_pwait" (func $epoll_pwait (param i32 i32 i32 i64 i32 i32) (result i32)))
  (memory (export "memory") 1)
  ${iovHelpersWat()}
  (func (export "_start")
    (local $sfd i32)
    (local $epInner i32)
    (local $epOuter i32)
    (local $child i32)
    (i64.store (i32.const 128) (i64.const ${USR1_BIT | USR2_BIT}))
    (drop (call $signal_mask (i32.const ${SignalMaskHow.BLOCK}) (i32.const 128) (i32.const 0)))
    ;; signalfd watches ONLY SIGUSR1 (signal A)
    (i64.store (i32.const 136) (i64.const ${USR1_BIT}))
    (local.set $sfd (call $signalfd (i32.const -1) (i32.const 136) (i32.const ${SignalfdFlag.NONBLOCK})))
    (local.set $epInner (call $epoll_create1 (i32.const 0)))
    (local.set $epOuter (call $epoll_create1 (i32.const 0)))
    (i32.store (i32.const 200) (i32.const ${EpollEventFlag.EPOLLIN | EpollEventFlag.EPOLLET | 0}))
    (i64.store (i32.const 208) (i64.const 10))
    (drop (call $epoll_ctl (local.get $epInner) (i32.const ${EpollCtlOp.ADD}) (local.get $sfd) (i32.const 200)))
    (i64.store (i32.const 208) (i64.const 20))
    (drop (call $epoll_ctl (local.get $epOuter) (i32.const ${EpollCtlOp.ADD}) (local.get $epInner) (i32.const 200)))
    ;; Fork child raises SIGUSR1 on itself: must NOT fire parent-installed epoll watch!
    (local.set $child (call $fork_begin))
    (if (i32.eqz (local.get $child))
      (then
        (drop (call $kill (call $getpid) (i32.const ${Signal.SIGUSR1})))
        (drop (call $epoll_pwait (local.get $epInner) (i32.const 320) (i32.const 4) (i64.const 0) (i32.const 0) (i32.const 72)))
        (drop (call $fork_exit (i32.load (i32.const 72))))
        (drop (call $fork_restore))))
    ;; 0: parent sees 0 after child-only pending SIGUSR1
    (drop (call $epoll_pwait (local.get $epInner) (i32.const 320) (i32.const 4) (i64.const 0) (i32.const 0) (i32.const 72)))
    (i32.store (i32.const 512) (i32.load (i32.const 72)))
    ;; 4: parent raises unrelated SIGUSR2 (signal B) -> outerEp sees 0!
    (drop (call $kill (call $getpid) (i32.const ${Signal.SIGUSR2})))
    (drop (call $epoll_pwait (local.get $epOuter) (i32.const 320) (i32.const 4) (i64.const 0) (i32.const 0) (i32.const 72)))
    (i32.store (i32.const 516) (i32.load (i32.const 72)))
    ;; 8: parent raises SIGUSR1 (signal A) -> outerEp fires (1)!
    (drop (call $kill (call $getpid) (i32.const ${Signal.SIGUSR1})))
    (drop (call $epoll_pwait (local.get $epOuter) (i32.const 320) (i32.const 4) (i64.const 0) (i32.const 0) (i32.const 72)))
    (i32.store (i32.const 520) (i32.load (i32.const 72)))
    ;; 12: outerEp ET edge consumed -> 0
    (drop (call $epoll_pwait (local.get $epOuter) (i32.const 320) (i32.const 4) (i64.const 0) (i32.const 0) (i32.const 72)))
    (i32.store (i32.const 524) (i32.load (i32.const 72)))
    ;; 16: second unrelated SIGUSR2 does NOT advance A-only signalfd child edge -> 0!
    (drop (call $kill (call $getpid) (i32.const ${Signal.SIGUSR2})))
    (drop (call $epoll_pwait (local.get $epOuter) (i32.const 320) (i32.const 4) (i64.const 0) (i32.const 0) (i32.const 72)))
    (i32.store (i32.const 528) (i32.load (i32.const 72)))
    (drop (call $fd_close (local.get $epOuter)))
    (drop (call $fd_close (local.get $epInner)))
    (drop (call $fd_close (local.get $sfd)))
    (call $emit_stdout (i32.const 512) (i32.const 20))))`
}

function efaultOneshotWat(): string {
  return `(module
  (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
  (import "runtime_proc" "eventfd" (func $eventfd (param i32 i32) (result i32)))
  (import "runtime_proc" "epoll_create1" (func $epoll_create1 (param i32) (result i32)))
  (import "runtime_proc" "epoll_ctl" (func $epoll_ctl (param i32 i32 i32 i32) (result i32)))
  (import "runtime_proc" "epoll_pwait" (func $epoll_pwait (param i32 i32 i32 i64 i32 i32) (result i32)))
  (memory (export "memory") 1)
  ${iovHelpersWat()}
  (func (export "_start")
    (local $ep i32)
    (local $ev1 i32)
    (local $ev2 i32)
    (local.set $ep (call $epoll_create1 (i32.const 0)))
    (local.set $ev1 (call $eventfd (i32.const 1) (i32.const ${EventfdFlag.NONBLOCK})))
    (local.set $ev2 (call $eventfd (i32.const 1) (i32.const ${EventfdFlag.NONBLOCK})))
    (i32.store (i32.const 200) (i32.const ${EpollEventFlag.EPOLLIN | EpollEventFlag.EPOLLONESHOT | 0}))
    (i64.store (i32.const 208) (i64.const 101))
    (drop (call $epoll_ctl (local.get $ep) (i32.const ${EpollCtlOp.ADD}) (local.get $ev1) (i32.const 200)))
    (i64.store (i32.const 208) (i64.const 102))
    (drop (call $epoll_ctl (local.get $ep) (i32.const ${EpollCtlOp.ADD}) (local.get $ev2) (i32.const 200)))
    ;; 0: 1-page memory = 65536 B; eventsPtr=65520 only fits 1 event, maxevents=2 MUST fail -EFAULT without disarming ONESHOT!
    (i32.store (i32.const 512) (call $epoll_pwait (local.get $ep) (i32.const 65520) (i32.const 2) (i64.const 0) (i32.const 0) (i32.const 72)))
    ;; 4, 8: retry with valid buffer -> rc=0, count=2
    (i32.store (i32.const 516) (call $epoll_pwait (local.get $ep) (i32.const 320) (i32.const 2) (i64.const 0) (i32.const 0) (i32.const 72)))
    (i32.store (i32.const 520) (i32.load (i32.const 72)))
    ;; 12: third call -> count=0 (both ONESHOT items now disarmed)
    (drop (call $epoll_pwait (local.get $ep) (i32.const 320) (i32.const 2) (i64.const 0) (i32.const 0) (i32.const 72)))
    (i32.store (i32.const 524) (i32.load (i32.const 72)))
    (drop (call $fd_close (local.get $ev2)))
    (drop (call $fd_close (local.get $ev1)))
    (drop (call $fd_close (local.get $ep)))
    (call $emit_stdout (i32.const 512) (i32.const 16))))`
}

function pipeInheritChildWat(): string {
  return `(module
  (import "runtime_proc" "epoll_ctl" (func $epoll_ctl (param i32 i32 i32 i32) (result i32)))
  (memory (export "memory") 1)
  (func (export "_start")
    ;; Inherited exact fds: 4=pipeR, 5=pipeW, 6=epfd. Register pipeR(4) on shared epfd(6) and exit!
    (i32.store (i32.const 64) (i32.const ${EpollEventFlag.EPOLLIN}))
    (i64.store (i32.const 72) (i64.const 444))
    (drop (call $epoll_ctl (i32.const 6) (i32.const ${EpollCtlOp.ADD}) (i32.const 4) (i32.const 64)))))`
}

function pipeInheritParentWat(spawnJson: string): string {
  const sp = encodeWatData(spawnJson)
  return `(module
  (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_fdstat_set_flags" (func $fd_fdstat_set_flags (param i32 i32) (result i32)))
  (import "runtime_proc" "pipe2" (func $pipe2 (param i32 i32) (result i32)))
  (import "runtime_proc" "spawn" (func $spawn (param i32 i32) (result i32)))
  (import "runtime_proc" "waitid" (func $waitid (param i32 i32 i32 i32) (result i32)))
  (import "runtime_proc" "fork_begin" (func $fork_begin (result i32)))
  (import "runtime_proc" "fork_exit" (func $fork_exit (param i32) (result i32)))
  (import "runtime_proc" "fork_restore" (func $fork_restore (result i32)))
  (import "runtime_proc" "epoll_create1" (func $epoll_create1 (param i32) (result i32)))
  (import "runtime_proc" "epoll_ctl" (func $epoll_ctl (param i32 i32 i32 i32) (result i32)))
  (import "runtime_proc" "epoll_pwait" (func $epoll_pwait (param i32 i32 i32 i64 i32 i32) (result i32)))
  (memory (export "memory") 2)
  (data (i32.const 2048) "${sp.hex}")
  (data (i32.const 4096) "A")
  ${iovHelpersWat()}
  (func (export "_start")
    (local $pipeR i32)
    (local $pipeW i32)
    (local $ep i32)
    (local $child i32)
    (local $pipeR2 i32)
    (local $pipeW2 i32)
    (local $pipeR3 i32)
    (local $pipeW3 i32)
    (local $ep2 i32)
    (local $ep3 i32)
    (local $rc i32)
    ;; 1. Spawn inheritance: pipe2(0) -> fds 4,5; epoll_create1 -> fd 6.
    (drop (call $pipe2 (i32.const 100) (i32.const 0)))
    (local.set $pipeR (i32.load (i32.const 100)))
    (local.set $pipeW (i32.load (i32.const 104)))
    (local.set $ep (call $epoll_create1 (i32.const 0)))
    (local.set $child (call $spawn (i32.const 2048) (i32.const ${sp.len})))
    ;; Wait for spawn child to ADD pipeR(4) to epfd(6) and exit (P_PID=1, WEXITED=4).
    (drop (call $waitid (i32.const 1) (local.get $child) (i32.const 128) (i32.const 4)))
    ;; Write 1 byte to pipeW(5); parent epoll_pwait(6) MUST see EPOLLIN and DEL MUST return 0!
    (drop (call $write_bytes (local.get $pipeW) (i32.const 4096) (i32.const 1) (i32.const 64)))
    (drop (call $epoll_pwait (local.get $ep) (i32.const 320) (i32.const 4) (i64.const 5000000000) (i32.const 0) (i32.const 72)))
    (i32.store (i32.const 512) (i32.load (i32.const 72)))
    (i32.store (i32.const 516) (i32.load (i32.const 320)))
    (i32.store (i32.const 520) (call $epoll_ctl (local.get $ep) (i32.const ${EpollCtlOp.DEL}) (local.get $pipeR) (i32.const 0)))
    ;; Drain that 1 byte from pipeR.
    (drop (call $read_bytes (local.get $pipeR) (i32.const 4100) (i32.const 1) (i32.const 64)))

    ;; 2. Fork inheritance: fork child calls epoll_ctl(ep2, ADD, pipeR2, EPOLLIN) and exits.
    (drop (call $pipe2 (i32.const 108) (i32.const 0)))
    (local.set $pipeR2 (i32.load (i32.const 108)))
    (local.set $pipeW2 (i32.load (i32.const 112)))
    (local.set $ep2 (call $epoll_create1 (i32.const 0)))
    (local.set $child (call $fork_begin))
    (if (i32.eqz (local.get $child))
      (then
        (i32.store (i32.const 200) (i32.const ${EpollEventFlag.EPOLLIN}))
        (i64.store (i32.const 208) (i64.const 555))
        (drop (call $epoll_ctl (local.get $ep2) (i32.const ${EpollCtlOp.ADD}) (local.get $pipeR2) (i32.const 200)))
        (drop (call $fork_exit (i32.const 0)))
        (drop (call $fork_restore))))
    (drop (call $write_bytes (local.get $pipeW2) (i32.const 4096) (i32.const 1) (i32.const 64)))
    (drop (call $epoll_pwait (local.get $ep2) (i32.const 320) (i32.const 4) (i64.const 5000000000) (i32.const 0) (i32.const 72)))
    (i32.store (i32.const 524) (i32.load (i32.const 72)))
    (i32.store (i32.const 528) (i32.load (i32.const 320)))
    (i32.store (i32.const 532) (call $epoll_ctl (local.get $ep2) (i32.const ${EpollCtlOp.DEL}) (local.get $pipeR2) (i32.const 0)))

    ;; 3. Pipe-full backpressure + read-room EPOLLOUT|EPOLLET on a fresh direct pipe
    ;; (single reader stays in direct mode with no async relay draining the writer ring).
    (drop (call $pipe2 (i32.const 116) (i32.const 0)))
    (local.set $pipeR3 (i32.load (i32.const 116)))
    (local.set $pipeW3 (i32.load (i32.const 120)))
    (drop (call $fd_fdstat_set_flags (local.get $pipeW3) (i32.const 4)))
    (local.set $ep3 (call $epoll_create1 (i32.const 0)))
    (i32.store (i32.const 200) (i32.const ${EpollEventFlag.EPOLLOUT | EpollEventFlag.EPOLLET | 0}))
    (i64.store (i32.const 208) (i64.const 666))
    (drop (call $epoll_ctl (local.get $ep3) (i32.const ${EpollCtlOp.ADD}) (local.get $pipeW3) (i32.const 200)))
    ;; Initial EPOLLOUT|EPOLLET -> 1
    (drop (call $epoll_pwait (local.get $ep3) (i32.const 320) (i32.const 4) (i64.const 0) (i32.const 0) (i32.const 72)))
    (i32.store (i32.const 536) (i32.load (i32.const 72)))
    ;; Fill pipeW3 until EAGAIN (6) using 4 KiB chunks at offset 8192.
    (block $full
      (loop $fill
        (local.set $rc (call $write_bytes (local.get $pipeW3) (i32.const 8192) (i32.const 4096) (i32.const 64)))
        (br_if $full (i32.ne (local.get $rc) (i32.const 0)))
        (br $fill)))
    ;; While full: EPOLLOUT count MUST be 0.
    (drop (call $epoll_pwait (local.get $ep3) (i32.const 320) (i32.const 4) (i64.const 0) (i32.const 0) (i32.const 72)))
    (i32.store (i32.const 540) (i32.load (i32.const 72)))
    ;; Read 4 KiB from pipeR3 to free room -> EPOLLOUT|EPOLLET MUST fire (1)!
    (drop (call $read_bytes (local.get $pipeR3) (i32.const 16384) (i32.const 4096) (i32.const 64)))
    (drop (call $epoll_pwait (local.get $ep3) (i32.const 320) (i32.const 4) (i64.const 5000000000) (i32.const 0) (i32.const 72)))
    (i32.store (i32.const 544) (i32.load (i32.const 72)))

    (drop (call $fd_close (local.get $ep3)))
    (drop (call $fd_close (local.get $pipeW3)))
    (drop (call $fd_close (local.get $pipeR3)))
    (drop (call $fd_close (local.get $ep2)))
    (drop (call $fd_close (local.get $pipeW2)))
    (drop (call $fd_close (local.get $pipeR2)))
    (drop (call $fd_close (local.get $ep)))
    (drop (call $fd_close (local.get $pipeW)))
    (drop (call $fd_close (local.get $pipeR)))
    (call $emit_stdout (i32.const 512) (i32.const 36))))`
}

export interface S3GuestBinaries {
  readonly pollrdhup: Uint8Array
  readonly epollCore: Uint8Array
  readonly execParent: Uint8Array
  readonly execChild: Uint8Array
  readonly execTrigger: Uint8Array
  readonly scmRights: Uint8Array
  readonly signalfdFork: Uint8Array
  readonly efaultOneshot: Uint8Array
  readonly pipeInheritParent: Uint8Array
  readonly pipeInheritChild: Uint8Array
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

export async function buildS3EpollGuests(): Promise<S3GuestBinaries> {
  const spawnJson = JSON.stringify({
    executable: S3_GUEST_PATHS.EXEC_TRIGGER,
    argv: [S3_GUEST_PATHS.EXEC_TRIGGER],
    env: {},
    cwd: "/",
    job: 0,
    fds: [],
    exactDescriptors: true,
  })
  const execJson = JSON.stringify({
    executable: S3_GUEST_PATHS.EXEC_CHILD,
    argv: [S3_GUEST_PATHS.EXEC_CHILD],
    env: {},
    cwd: "/",
    fds: [],
    exactDescriptors: true,
  })
  const pipeChildSpawnJson = JSON.stringify({
    executable: S3_GUEST_PATHS.PIPE_INHERIT_CHILD,
    argv: [S3_GUEST_PATHS.PIPE_INHERIT_CHILD],
    env: {},
    cwd: "/",
    job: 0,
    fds: [],
    exactDescriptors: true,
  })
  const [
    pollrdhup,
    epollCore,
    execParent,
    execChild,
    execTrigger,
    scmRights,
    signalfdFork,
    efaultOneshot,
    pipeInheritParent,
    pipeInheritChild,
  ] = await Promise.all([
    compileWabt("s3-pollrdhup.wat", pollrdhupGuestWat()),
    compileWabt("s3-epoll-core.wat", epollCoreGuestWat()),
    compileWabt("s3-exec-parent.wat", execParentWat(spawnJson, execJson)),
    compileWabt("s3-exec-child.wat", execEpollOnlyChildWat()),
    compileWabt("s3-exec-trigger.wat", execTriggerWat()),
    compileWabt("s3-scm-rights.wat", scmRightsEpollWat()),
    compileWabt("s3-signalfd-fork.wat", signalfdForkEpollWat()),
    compileWabt("s3-efault-oneshot.wat", efaultOneshotWat()),
    compileWabt("s3-pipe-inherit-parent.wat", pipeInheritParentWat(pipeChildSpawnJson)),
    compileWabt("s3-pipe-inherit-child.wat", pipeInheritChildWat()),
  ])
  return {
    pollrdhup,
    epollCore,
    execParent,
    execChild,
    execTrigger,
    scmRights,
    signalfdFork,
    efaultOneshot,
    pipeInheritParent,
    pipeInheritChild,
  }
}
