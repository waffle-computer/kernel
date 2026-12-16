import { expect, test } from "bun:test"
import { EINVAL, ENOSYS } from "../core/control/errno.js"
import {
  enterTemporaryMask,
  FORK_LANDING_PENDING,
  leaveTemporaryMask,
} from "../proc/abi/temporary-mask.js"
import { fixedSignalMask, SignalMaskHow } from "../proc/signals.js"
import { ProcessErrno, ProcessError } from "../proc/types.js"
import { stubSignalBackend } from "./fixtures/signal-backend-stub.js"

// The temporary mask of `epoll_pwait` and `ppoll` on backends the runtime guest probes cannot
// reach: an executor without a process, and an own-memory member that blocks every signal.

const MASK = 0b10n
const PREVIOUS = 0b1n

const backend = stubSignalBackend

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

test("a refused restore returns its errno instead of throwing, as a refused swap does", () => {
  const delivered: string[] = []
  const b = backend({
    restoreTemporaryMask: () => {
      throw new ProcessError(ProcessErrno.INVAL, "mask refused")
    },
    dispatchIfDeliverable: () => delivered.push("deliver"),
  })
  expect(leaveTemporaryMask(b, PREVIOUS, 0)).toBe(-EINVAL)
  expect(delivered).toEqual([])
})
