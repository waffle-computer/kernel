import { expect, test } from "bun:test"
import { EINVAL, ENOSYS } from "../core/control/errno.js"
import type { SignalHandlerBackend } from "../proc/abi/signal-handlers.js"
import {
  enterTemporaryMask,
  FORK_LANDING_PENDING,
  leaveTemporaryMask,
} from "../proc/abi/temporary-mask.js"
import { fixedSignalMask, SignalMaskHow } from "../proc/signals.js"

// The temporary mask of `epoll_pwait` and `ppoll` on backends the runtime guest probes cannot
// reach: an executor without a process, and an own-memory member that blocks every signal.

const MASK = 0b10n
const PREVIOUS = 0b1n

function backend(overrides: Partial<SignalHandlerBackend>): SignalHandlerBackend {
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

test("no mask installs nothing and restores nothing", () => {
  const restored: bigint[] = []
  const b = backend({ restoreTemporaryMask: (mask) => (restored.push(mask), 0) })
  expect(enterTemporaryMask(b, undefined)).toEqual({ previous: undefined })
  expect(leaveTemporaryMask(b, undefined, -1)).toBe(-1)
  expect(restored).toEqual([])
})

test("an executor without a process refuses a mask with ENOSYS", () => {
  expect(enterTemporaryMask(backend({}), MASK)).toEqual({ error: -ENOSYS })
})

test("an own-memory member refuses to unblock with EINVAL instead of throwing", () => {
  const member = backend({
    swapTemporaryMask: (mask) => ({
      result: 0,
      previous: fixedSignalMask(SignalMaskHow.SETMASK, mask),
    }),
  })
  expect(enterTemporaryMask(member, 0n)).toEqual({ error: -EINVAL })
})

test("a normal return restores, delivers, then reports a fork landing over the result", () => {
  const calls: string[] = []
  let landing = false
  const b = backend({
    swapTemporaryMask: () => ({ result: 0, previous: PREVIOUS }),
    restoreTemporaryMask: (mask) => (calls.push(`restore ${mask}`), 0),
    dispatchIfDeliverable: () => {
      calls.push("deliver")
      landing = true
    },
    hasPendingLanding: () => landing,
  })
  const entry = enterTemporaryMask(b, MASK)
  expect(entry).toEqual({ previous: PREVIOUS })
  expect(leaveTemporaryMask(b, PREVIOUS, 0)).toBe(FORK_LANDING_PENDING)
  expect(calls).toEqual([`restore ${PREVIOUS}`, "deliver"])
})
