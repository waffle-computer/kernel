import { ENOSYS } from "../../core/control/errno.js"
import type { SignalHandlerBackend } from "../../proc/abi/signal-handlers.js"

/** A signal backend whose every operation refuses with `-ENOSYS` unless overridden. */
export function stubSignalBackend(overrides: Partial<SignalHandlerBackend>): SignalHandlerBackend {
  const refused = () => -ENOSYS
  return {
    assertNotLanding: () => {},
    hasPendingLanding: () => false,
    checkActive: () => {},
    checkFatal: () => {},
    interrupted: () => 0,
    signal: refused,
    defaultSignal: refused,
    signalMask: refused,
    signalPending: refused,
    claimSignal: refused,
    sigsuspend: refused,
    sigtimedwait: refused,
    ...overrides,
  }
}
