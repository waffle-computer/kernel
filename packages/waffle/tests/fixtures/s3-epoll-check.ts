import { EBADF, EFAULT, EINVAL, ELOOP, EEXIST, ENOENT, EPERM } from "../../core/control/errno.js"
import { EpollEventFlag } from "../../core/wasi/event-fd-constants.js"
import { EVENTRWFLAGS_RDHUP, EVENTRWFLAGS_REVENTS } from "../../core/wasi/poll-state.js"

export const S3_GUEST_PATHS = Object.freeze({
  POLLRDHUP: "/usr/bin/s3-pollrdhup.wasm",
  EPOLL_CORE: "/usr/bin/s3-epoll-core.wasm",
  EXEC_PARENT: "/usr/bin/s3-exec-parent.wasm",
  EXEC_CHILD: "/usr/bin/s3-exec-child.wasm",
  EXEC_TRIGGER: "/usr/bin/s3-exec-trigger.wasm",
  SCM_RIGHTS: "/usr/bin/s3-scm-rights.wasm",
  SIGNALFD_FORK: "/usr/bin/s3-signalfd-fork.wasm",
  EFAULT_ONESHOT: "/usr/bin/s3-efault-oneshot.wasm",
  PIPE_INHERIT_PARENT: "/usr/bin/s3-pipe-inherit-parent.wasm",
  PIPE_INHERIT_CHILD: "/usr/bin/s3-pipe-inherit-child.wasm",
} as const)

function assertEq<T>(actual: T, expected: T, label: string): void {
  if (actual !== expected) {
    throw new Error(`${label}: expected ${String(expected)}, got ${String(actual)}`)
  }
}

export function verifyS3PollrdhupStdout(bytes: Uint8Array): void {
  assertEq(bytes.byteLength, 32, "s3-pollrdhup stdout length")
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  // 0: poll_oneoff([CLOCK(0), FD_RDHUP]) with unread bytes before FIN -> 1 event (clock only)
  assertEq(dv.getInt32(0, true), 1, "rdhup before FIN nevents")
  assertEq(dv.getUint32(4, true), 100, "rdhup before FIN fired clock userdata")
  // 8: after peer SHUT_WR, FD_RDHUP fires with REVENTS | RDHUP
  assertEq(dv.getInt32(8, true), 1, "rdhup after FIN nevents")
  const rdhupFlags = dv.getUint32(12, true)
  assertEq(
    rdhupFlags & (EVENTRWFLAGS_REVENTS | EVENTRWFLAGS_RDHUP),
    EVENTRWFLAGS_REVENTS | EVENTRWFLAGS_RDHUP,
    "FD_RDHUP rwflags",
  )
  // 16: FD_READ reuse also carries EVENTRWFLAGS_RDHUP
  const readFlags = dv.getUint32(16, true)
  assertEq(readFlags & EVENTRWFLAGS_RDHUP, EVENTRWFLAGS_RDHUP, "FD_READ carries EVENTRWFLAGS_RDHUP")
  // 20: datagram FD_RDHUP with clock(0) -> 1 event (clock only, rdhup=false)
  assertEq(dv.getInt32(20, true), 1, "dgram rdhup nevents")
  // 24: local shutdown(SHUT_RD) -> epoll_pwait reports 1 event with EPOLLRDHUP
  assertEq(dv.getInt32(24, true), 1, "local SHUT_RD epoll count")
  assertEq(
    dv.getUint32(28, true) & EpollEventFlag.EPOLLRDHUP,
    EpollEventFlag.EPOLLRDHUP,
    "local SHUT_RD EPOLLRDHUP bit",
  )
}

export function verifyS3EpollCoreStdout(bytes: Uint8Array): void {
  assertEq(bytes.byteLength, 96, "s3-epoll-core stdout length")
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  assertEq(dv.getInt32(0, true), -EINVAL, "epoll_create1 bad flags")
  assertEq(dv.getInt32(4, true), EINVAL, "fd_read(epfd) EINVAL")
  assertEq(dv.getInt32(8, true), EINVAL, "fd_write(epfd) EINVAL")
  assertEq(dv.getInt32(12, true), -EFAULT, "epoll_ctl null eventPtr")
  assertEq(dv.getInt32(16, true), -EBADF, "epoll_ctl bad fd")
  assertEq(dv.getInt32(20, true), -EPERM, "epoll_ctl regular file EPERM")
  assertEq(dv.getInt32(24, true), -EINVAL, "epoll_ctl self-add EINVAL")
  assertEq(dv.getInt32(28, true), -EINVAL, "epoll_ctl bad op EINVAL")
  assertEq(dv.getInt32(32, true), -EINVAL, "epoll_ctl EPOLLEXCLUSIVE|ONESHOT EINVAL")
  assertEq(dv.getInt32(36, true), -EEXIST, "epoll_ctl duplicate EEXIST")
  assertEq(dv.getInt32(40, true), -ENOENT, "epoll_ctl absent DEL ENOENT")
  assertEq(dv.getInt32(44, true), -ELOOP, "epoll_ctl depth > 4 ELOOP")
  // 48, 52: EFD_SEMAPHORE count-2 read(1) does not retrigger EPOLLIN|EPOLLET
  assertEq(dv.getInt32(48, true), 1, "sem first ET wait count")
  assertEq(dv.getInt32(52, true), 0, "sem after read(1) ET wait count")
  // 56..72: LT+ET round-robin sequence [1, 2, 3, 1, 2]
  assertEq(dv.getInt32(56, true), 1, "rr[0]")
  assertEq(dv.getInt32(60, true), 2, "rr[1]")
  assertEq(dv.getInt32(64, true), 3, "rr[2]")
  assertEq(dv.getInt32(68, true), 1, "rr[3]")
  assertEq(dv.getInt32(72, true), 2, "rr[4]")
  // 76, 80: large valid maxevents (1_000_000) returns rc=0, count=1
  assertEq(dv.getInt32(76, true), 0, "large maxevents rc")
  assertEq(dv.getInt32(80, true), 1, "large maxevents count")
  // 84: epoll_pwait null eventsPtr -> -EFAULT
  assertEq(dv.getInt32(84, true), -EFAULT, "epoll_pwait EFAULT")
  // 88, 92: 5-level nested epoll delivered leaf readiness + /proc/self/fd label matched
  assertEq(dv.getInt32(88, true), 1, "5-level nested epoll ready count")
  assertEq(dv.getInt32(92, true), 1, "proc fd label anon_inode:[eventpoll]")
}

export function verifyS3ExecEpollOnlyStdout(bytes: Uint8Array): void {
  assertEq(bytes.byteLength, 16, "s3-exec-epoll-only stdout length")
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  // Bitmask of woken sources: 1 = socket SHUT_RD (EPOLLRDHUP), 2 = foreign pipe HUP, 4 = TTY IN
  assertEq(dv.getUint32(0, true), 7, "all 3 epoll-only sources woke (socket|pipe|tty)")
  assertEq(
    dv.getUint32(4, true) & EpollEventFlag.EPOLLRDHUP,
    EpollEventFlag.EPOLLRDHUP,
    "socket EPOLLRDHUP",
  )
  assertEq(
    dv.getUint32(8, true) & EpollEventFlag.EPOLLHUP,
    EpollEventFlag.EPOLLHUP,
    "pipe EPOLLHUP",
  )
  assertEq(dv.getUint32(12, true) & EpollEventFlag.EPOLLIN, EpollEventFlag.EPOLLIN, "tty EPOLLIN")
}

export function verifyS3ScmRightsStdout(bytes: Uint8Array): void {
  assertEq(bytes.byteLength, 20, "s3-scm-rights stdout length")
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  assertEq(dv.getInt32(0, true), 1, "received 1 epfd via SCM_RIGHTS")
  assertEq(dv.getInt32(4, true), 0, "poll_oneoff(epfd) rc")
  assertEq(dv.getInt32(8, true), 1, "poll_oneoff(epfd) nevents")
  assertEq(dv.getInt32(12, true), 0, "epoll_pwait after poll(epfd) rc")
  assertEq(dv.getInt32(16, true), 1, "epoll_pwait after non-consuming poll(epfd) count")
}

export function verifyS3SignalfdForkStdout(bytes: Uint8Array): void {
  assertEq(bytes.byteLength, 20, "s3-signalfd-fork stdout length")
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  // 0: parent count after child-only SIGUSR1 -> 0
  assertEq(dv.getInt32(0, true), 0, "parent unaffected by child pending SIGUSR1")
  // 4: outerEp count after unrelated SIGUSR2 -> 0
  assertEq(dv.getInt32(4, true), 0, "outerEp unaffected by unrelated SIGUSR2 before USR1")
  // 8: outerEp count after parent SIGUSR1 -> 1
  assertEq(dv.getInt32(8, true), 1, "outerEp fired on parent SIGUSR1")
  // 12: outerEp count after consuming edge -> 0
  assertEq(dv.getInt32(12, true), 0, "outerEp ET quiet after consume")
  // 16: outerEp count after second unrelated SIGUSR2 -> 0 (did not advance A-only edge!)
  assertEq(dv.getInt32(16, true), 0, "outerEp unaffected by unrelated SIGUSR2 after consume")
}

export function verifyS3EfaultOneshotStdout(bytes: Uint8Array): void {
  assertEq(bytes.byteLength, 16, "s3-efault-oneshot stdout length")
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  // 0: epoll_pwait(eventsPtr=65520, maxevents=2) on 64KiB memory -> -EFAULT without disarming ONESHOT
  assertEq(dv.getInt32(0, true), -EFAULT, "short eventsPtr maxevents=2 returns -EFAULT")
  // 4, 8: retry with valid buffer -> rc=0, count=2 (both EPOLLONESHOT items preserved!)
  assertEq(dv.getInt32(4, true), 0, "retry epoll_pwait rc")
  assertEq(dv.getInt32(8, true), 2, "retry epoll_pwait delivers both EPOLLONESHOT events")
  // 12: third call sees 0 (both EPOLLONESHOT items now disarmed)
  assertEq(dv.getInt32(12, true), 0, "subsequent epoll_pwait count after ONESHOT consumed")
}

export function verifyS3PipeInheritStdout(bytes: Uint8Array): void {
  assertEq(bytes.byteLength, 36, "s3-pipe-inherit stdout length")
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  // 0..8: spawn child ADD + exit -> parent write wakes parent epoll_pwait(EPOLLIN), DEL=0
  assertEq(dv.getInt32(0, true), 1, "spawn pipe inherit epoll_pwait count")
  assertEq(
    dv.getUint32(4, true) & EpollEventFlag.EPOLLIN,
    EpollEventFlag.EPOLLIN,
    "spawn pipe inherit EPOLLIN",
  )
  assertEq(dv.getInt32(8, true), 0, "spawn pipe inherit epoll_ctl DEL rc")
  // 12..20: fork child ADD + exit -> parent write wakes parent epoll_pwait(EPOLLIN), DEL=0
  assertEq(dv.getInt32(12, true), 1, "fork pipe inherit epoll_pwait count")
  assertEq(
    dv.getUint32(16, true) & EpollEventFlag.EPOLLIN,
    EpollEventFlag.EPOLLIN,
    "fork pipe inherit EPOLLIN",
  )
  assertEq(dv.getInt32(20, true), 0, "fork pipe inherit epoll_ctl DEL rc")
  // 24..32: pipe-full backpressure clears EPOLLOUT; read restores EPOLLOUT|EPOLLET
  assertEq(dv.getInt32(24, true), 1, "pipe EPOLLOUT initial ET count")
  assertEq(dv.getInt32(28, true), 0, "pipe EPOLLOUT count while full")
  assertEq(dv.getInt32(32, true), 1, "pipe EPOLLOUT ET count after read frees room")
}
