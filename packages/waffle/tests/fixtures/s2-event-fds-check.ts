import { EAGAIN, EFAULT, EINVAL, ENOTCAPABLE, SUCCESS } from "../../core/control/errno.js"
import { SignalfdSiginfoLayout } from "../../core/wasi/event-fd-constants.js"
import { Signal } from "../../proc/types.js"

export const S2_GUEST_PATHS = {
  EVENTFD: "/usr/bin/s2-eventfd",
  TIMERFD: "/usr/bin/s2-timerfd",
  SIGNALFD: "/usr/bin/s2-signalfd",
  EXEC_PARENT: "/usr/bin/s2-exec-parent",
  EXEC_CHILD: "/usr/bin/s2-exec-child",
  FORK_SIGNALFD: "/usr/bin/s2-fork-signalfd",
  SCM_RIGHTS: "/usr/bin/s2-scm-rights",
  EFAULT_IO: "/usr/bin/s2-efault-io",
} as const

function assertEqual<T>(actual: T, expected: T, label: string): void {
  if (actual !== expected) {
    throw new Error(`${label}: expected ${String(expected)}, got ${String(actual)}`)
  }
}

function assertAtLeast(actual: bigint, min: bigint, label: string): void {
  if (actual < min) {
    throw new Error(`${label}: expected >= ${String(min)}, got ${String(actual)}`)
  }
}

export function verifyEventfdStdout(bytes: Uint8Array): void {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  assertEqual(dv.getUint32(0, true), SUCCESS, "eventfd write errno")
  assertEqual(dv.getUint32(4, true), SUCCESS, "eventfd poll errno")
  assertEqual(dv.getUint32(8, true), 1, "eventfd poll nevents")
  assertEqual(dv.getUint32(12, true), SUCCESS, "eventfd read errno")
  assertEqual(dv.getBigUint64(16, true), 12n, "eventfd counter value")
  assertEqual(dv.getUint32(24, true), SUCCESS, "eventfd set_flags errno")
  assertEqual(dv.getUint32(28, true), EAGAIN, "eventfd empty nonblock read")
  assertEqual(dv.getUint32(32, true), EINVAL, "eventfd short read")
  assertEqual(dv.getUint32(36, true), EINVAL, "eventfd UINT64_MAX write")
  assertEqual(dv.getBigUint64(40, true), 1n, "semaphore read 1")
  assertEqual(dv.getBigUint64(48, true), 1n, "semaphore read 2")
  assertEqual(dv.getUint32(56, true), EAGAIN, "semaphore read 3")
}

export function verifyTimerfdStdout(bytes: Uint8Array): void {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  assertEqual(dv.getUint32(0, true), SUCCESS, "timerfd settime errno")
  assertEqual(dv.getUint32(4, true), SUCCESS, "timerfd gettime errno")
  assertEqual(dv.getBigInt64(8, true), 15_000_000n, "timerfd gettime interval_nsec")
  assertEqual(dv.getUint32(16, true), SUCCESS, "timerfd poll errno")
  assertEqual(dv.getUint32(20, true), 1, "timerfd poll nevents")
  assertEqual(dv.getUint32(24, true), SUCCESS, "timerfd first read errno")
  assertAtLeast(dv.getBigUint64(32, true), 1n, "timerfd first expirations")
  assertEqual(dv.getUint32(40, true), SUCCESS, "timerfd second read errno")
  assertAtLeast(dv.getBigUint64(48, true), 1n, "timerfd second expirations")
  assertEqual(dv.getUint32(56, true), EINVAL, "timerfd write errno")
}

export function verifySignalfdStdout(bytes: Uint8Array): void {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  assertEqual(dv.getUint32(0, true), EAGAIN, "signalfd empty nonblock read")
  assertEqual(dv.getUint32(4, true), SUCCESS, "signalfd poll errno")
  assertEqual(dv.getUint32(8, true), 1, "signalfd poll nevents")
  assertEqual(dv.getUint32(12, true), SUCCESS, "signalfd multi-read errno")
  assertEqual(dv.getUint32(16, true), 2 * SignalfdSiginfoLayout.BYTES, "signalfd multi-read bytes")
  const signos = [dv.getUint32(20, true), dv.getUint32(24, true)].toSorted((a, b) => a - b)
  assertEqual(signos[0], Signal.SIGUSR1, "signalfd first signo")
  assertEqual(signos[1], Signal.SIGUSR2, "signalfd second signo")
  if (dv.getInt32(28, true) < 0) {
    throw new Error(`signalfd update fd failed: ${dv.getInt32(28, true)}`)
  }
  assertEqual(dv.getUint32(32, true), EAGAIN, "signalfd O_NONBLOCK preserved after mask update")
  assertEqual(dv.getUint32(36, true), EINVAL, "signalfd short read")
  assertEqual(dv.getUint32(40, true), EINVAL, "signalfd write errno")
}

export function verifyExecZeroImportStdout(bytes: Uint8Array): void {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  assertEqual(dv.getUint32(0, true), SUCCESS, "exec inherited eventfd errno")
  assertEqual(dv.getBigUint64(8, true), 42n, "exec inherited eventfd value")
  assertEqual(dv.getUint32(16, true), SUCCESS, "exec inherited timerfd errno")
  assertAtLeast(dv.getBigUint64(24, true), 1n, "exec inherited timerfd expirations")
  assertEqual(dv.getUint32(32, true), SUCCESS, "exec inherited signalfd errno")
  assertEqual(dv.getUint32(36, true), Signal.SIGUSR1, "exec inherited signalfd signo")
}

export function verifyForkSignalfdStdout(bytes: Uint8Array): void {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  assertEqual(dv.getUint32(0, true), SUCCESS, "fork child signalfd read errno")
  assertEqual(dv.getUint32(4, true), Signal.SIGUSR1, "fork child signalfd signo")
  assertEqual(dv.getUint32(8, true), EAGAIN, "fork child second read drained")
  assertEqual(dv.getUint32(12, true), EAGAIN, "fork parent signalfd isolated")
}

export function verifyScmRightsStdout(bytes: Uint8Array): void {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  assertEqual(dv.getUint32(0, true), 3, "scm_rights batch received count")
  assertEqual(dv.getUint32(4, true), SUCCESS, "scm_rights eventfd read errno")
  assertEqual(dv.getBigUint64(8, true), 19n, "scm_rights eventfd value")
  assertEqual(dv.getUint32(16, true), SUCCESS, "scm_rights timerfd read errno")
  assertAtLeast(dv.getBigUint64(24, true), 1n, "scm_rights timerfd expirations")
  assertEqual(dv.getUint32(32, true), SUCCESS, "scm_rights signalfd read errno")
  assertEqual(dv.getUint32(36, true), Signal.SIGUSR1, "scm_rights signalfd signo")
  assertEqual(dv.getUint32(40, true), 1, "scm_rights attenuated received count")
  assertEqual(dv.getUint32(44, true), ENOTCAPABLE, "scm_rights attenuated write ENOTCAPABLE")
  assertEqual(dv.getUint32(48, true), SUCCESS, "scm_rights attenuated read errno")
  assertEqual(dv.getBigUint64(56, true), 7n, "scm_rights attenuated eventfd value")
}

export function verifyEfaultIoStdout(bytes: Uint8Array): void {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  assertEqual(dv.getUint32(0, true), EFAULT, "eventfd bad nreadPtr EFAULT")
  assertEqual(dv.getUint32(4, true), SUCCESS, "eventfd subsequent valid read errno")
  assertEqual(dv.getBigUint64(8, true), 9n, "eventfd counter preserved after bad nreadPtr")
  assertEqual(dv.getUint32(16, true), EFAULT, "eventfd bad nwrittenPtr EFAULT")
  assertEqual(dv.getUint32(20, true), SUCCESS, "eventfd read after bad nwrittenPtr errno")
  assertEqual(dv.getBigUint64(24, true), 9n, "eventfd counter unchanged after bad nwrittenPtr")
  assertEqual(dv.getUint32(32, true), EFAULT, "eventfd bad iov span EFAULT")
  assertEqual(dv.getBigUint64(40, true), 9n, "eventfd counter preserved after bad iov span")
  assertEqual(dv.getUint32(48, true), EFAULT, "timerfd bad nreadPtr EFAULT")
  assertEqual(dv.getUint32(52, true), SUCCESS, "timerfd valid read errno")
  assertAtLeast(dv.getBigUint64(56, true), 1n, "timerfd ticks preserved after bad nreadPtr")
  assertEqual(dv.getUint32(64, true), EFAULT, "signalfd bad nreadPtr EFAULT")
  assertEqual(dv.getUint32(68, true), SUCCESS, "signalfd valid read errno")
  assertEqual(dv.getUint32(72, true), Signal.SIGUSR1, "signalfd pending signal preserved")
}
