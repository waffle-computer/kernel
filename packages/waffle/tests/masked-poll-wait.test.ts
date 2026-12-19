import { expect, test } from "bun:test"
import { ContinuationFailure } from "../browser/worker/completion.js"
import { EINTR, EINVAL, ENOMEM, EPERM, EPIPE, SUCCESS } from "../core/control/errno.js"
import {
  SignalDispatchKind,
  type SignalDispatchResult,
  type SignalDispatcherHandle,
} from "../core/control/signal-restart.js"
import type { Stream } from "../core/descriptors.js"
import { FilesystemError } from "../core/filesystem.js"
import { Wasi } from "../core/index.js"
import { RIGHTS_ALL } from "../core/rights.js"
import { EVENTTYPE_FD_READ, type WasiOptions } from "../core/wasi/constants.js"
import {
  EVENTTYPE_CLOCK,
  EventRecord,
  SubscriptionClock,
  SubscriptionFdReadwrite,
  SubscriptionRecord,
} from "../core/wasi/poll-layout.js"
import { pollOneoff } from "../core/wasi/poll-locks.js"
import { runMaskedPoll } from "../proc/abi/ppoll.js"
import { FORK_LANDING_PENDING } from "../proc/abi/temporary-mask.js"
import { ProcessErrno, ProcessError } from "../proc/types.js"
import { stubSignalBackend } from "./fixtures/signal-backend-stub.js"

// `runtime_proc.ppoll`'s exits that the guest probes cannot force: a handler's `siglongjmp`, a
// fork landing, host failures in the wait or the restore, and an interrupt another thread takes.

const SUBS = 0
const OUT = 256
const NEVENTS = 512
const SIGMASK = 520
const MASK = 0b10n
const PREVIOUS = 0b1n
const CLOCK_MONOTONIC = 1
const NEVER_NS = 60_000_000_000n
const USERDATA = 7n
const CLOCK_USERDATA = 8n

interface PollHarness {
  readonly wasi: Wasi
  readonly view: DataView
  readonly log: string[]
}

interface HarnessOptions {
  readonly interruptPending?: () => boolean
  readonly dispatch?: () => SignalDispatchResult
  /** The word a secondary sleeps on, and its sleep. */
  readonly park?: Int32Array
  readonly wait?: WasiOptions["wait"]
}

function harness(options: HarnessOptions): PollHarness {
  const memory = new WebAssembly.Memory({ initial: 1 })
  const log: string[] = []
  const dispatch = options.dispatch
  const signalDispatcher: SignalDispatcherHandle | undefined = dispatch && {
    hasDispatcher: true,
    endRequestPending: false,
    deliveryHinted: false,
    dispatchPendingSignals: () => {
      log.push("dispatch")
      return dispatch()
    },
    dispatchAfterEffect: () => log.push("after effect"),
  }
  const wasi = new Wasi({
    fs: {} as never,
    args: ["masked-poll-wait"],
    env: {},
    preopens: {},
    stdout: () => {},
    stderr: () => {},
    diagnostic: () => log.push("diagnostic"),
    sleep: () => {},
    interruptPending: options.interruptPending ?? (() => false),
    signalDispatcher,
    ...(options.park ? { park: options.park, wait: options.wait } : {}),
  })
  wasi.bindMemory(memory)
  const view = new DataView(memory.buffer)
  view.setBigUint64(SIGMASK, MASK, true)
  return { wasi, view, log }
}

function writeClock(view: DataView, timeoutNs: bigint, at = SUBS, userdata = USERDATA) {
  view.setBigUint64(at, userdata, true)
  view.setUint8(at + SubscriptionRecord.Type, EVENTTYPE_CLOCK)
  view.setUint32(at + SubscriptionClock.Id, CLOCK_MONOTONIC, true)
  view.setBigUint64(at + SubscriptionClock.Timeout, timeoutNs, true)
}

/** A read subscription on a stream that logs its wake release. */
function writeStream(h: PollHarness, readiness: Stream["readiness"]) {
  const stream: Stream = {
    kind: "pipe",
    read: () => 0,
    write: () => 0,
    readiness,
    unwatchReadiness: () => h.log.push("unwatch"),
  }
  const fd = h.wasi.descriptors.open(stream, RIGHTS_ALL, RIGHTS_ALL)
  h.view.setBigUint64(SUBS, USERDATA, true)
  h.view.setUint8(SUBS + SubscriptionRecord.Type, EVENTTYPE_FD_READ)
  h.view.setUint32(SUBS + SubscriptionFdReadwrite.Fd, fd, true)
}

const idle = () => ({ readable: false, writable: false, hangup: false })
const readable = () => ({ readable: true, writable: false, hangup: false })

function maskBackend(h: PollHarness, landing: () => boolean = () => false) {
  return stubSignalBackend({
    hasPendingLanding: landing,
    swapTemporaryMask: (mask) => {
      h.log.push(`swap ${mask}`)
      return { result: 0, previous: PREVIOUS }
    },
    restoreTemporaryMask: (mask) => {
      h.log.push(`restore ${mask}`)
      return 0
    },
    dispatchIfDeliverable: () => h.log.push("deliver"),
  })
}

function maskedPoll(h: PollHarness, backend = maskBackend(h), count = 1) {
  return runMaskedPoll(h.wasi.state, backend, SUBS, OUT, count, NEVENTS, SIGMASK)
}

const handlerRan = (): SignalDispatchResult => ({
  kind: SignalDispatchKind.dispatched,
  handlersRun: 1,
  restart: false,
  endsDownload: false,
})

test("a handler's siglongjmp keeps the temporary mask but releases the wait's registrations", () => {
  const unwind = new WebAssembly.Exception(new WebAssembly.Tag({ parameters: [] }), [])
  const h = harness({
    interruptPending: () => true,
    dispatch: () => {
      throw unwind
    },
  })
  writeStream(h, idle)
  let thrown: unknown
  try {
    maskedPoll(h)
  } catch (error) {
    thrown = error
  }
  expect(thrown).toBe(unwind)
  expect(h.log).toEqual([`swap ${MASK}`, "unwatch", "dispatch"])
})

test("an interrupted wait with a fork landing returns 1 and leaves the mask to the landing", () => {
  let landing = false
  const h = harness({
    interruptPending: () => true,
    dispatch: () => {
      landing = true
      return handlerRan()
    },
  })
  writeClock(h.view, NEVER_NS)
  const backend = maskBackend(h, () => landing)
  expect(maskedPoll(h, backend)).toBe(FORK_LANDING_PENDING)
  expect(h.log).toEqual([`swap ${MASK}`, "dispatch"])
})

test("an interrupted wait whose handler ran restores the mask and returns EINTR", () => {
  const h = harness({ interruptPending: () => true, dispatch: handlerRan })
  writeClock(h.view, NEVER_NS)
  expect(maskedPoll(h)).toBe(-EINTR)
  expect(h.log).toEqual([`swap ${MASK}`, "dispatch", `restore ${PREVIOUS}`, "deliver"])
})

test("a ready descriptor wins over a pending signal, which waits for the caller's mask", () => {
  const h = harness({ interruptPending: () => true, dispatch: handlerRan })
  writeStream(h, readable)
  writeClock(h.view, 0n, SUBS + SubscriptionRecord.Bytes, CLOCK_USERDATA)
  expect(maskedPoll(h, maskBackend(h), 2)).toBe(SUCCESS)
  expect(h.log).toEqual([`swap ${MASK}`, "unwatch", `restore ${PREVIOUS}`, "deliver"])
  // The clock has expired too, so both events come back.
  expect(h.view.getUint32(NEVENTS, true)).toBe(2)
  expect(h.view.getBigUint64(OUT, true)).toBe(CLOCK_USERDATA)
  expect(h.view.getBigUint64(OUT + EventRecord.Bytes, true)).toBe(USERDATA)
})

test("a pending signal wins over an expired timeout", () => {
  const h = harness({ interruptPending: () => true, dispatch: handlerRan })
  writeClock(h.view, 0n)
  expect(maskedPoll(h)).toBe(-EINTR)
  expect(h.log).toEqual([`swap ${MASK}`, "dispatch", `restore ${PREVIOUS}`, "deliver"])
})

test("a filesystem error in the wait restores the mask and returns its errno", () => {
  const h = harness({})
  writeStream(h, () => {
    throw new FilesystemError(EPIPE)
  })
  expect(maskedPoll(h)).toBe(-EPIPE)
  expect(h.log).toEqual([`swap ${MASK}`, "unwatch", `restore ${PREVIOUS}`, "deliver"])
})

test("a process error in the wait restores the mask and returns its errno", () => {
  const h = harness({
    interruptPending: () => true,
    dispatch: () => {
      throw new ProcessError(ProcessErrno.PERM, "dispatch refused")
    },
  })
  writeClock(h.view, NEVER_NS)
  expect(maskedPoll(h)).toBe(-EPERM)
  expect(h.log).toEqual([`swap ${MASK}`, "dispatch", `restore ${PREVIOUS}`, "deliver"])
})

test("a failed host allocation in the wait restores the mask, writes nothing and returns ENOMEM", () => {
  const h = harness({})
  writeStream(h, () => {
    throw new RangeError("Array buffer allocation failed")
  })
  const result = maskedPoll(h)
  expect(h.log).toEqual([`swap ${MASK}`, "unwatch", `restore ${PREVIOUS}`, "deliver"])
  expect(result).toBe(-ENOMEM)
})

test("an error without an errno propagates out of the wait unreported", () => {
  const bug = new TypeError("service went away")
  const h = harness({})
  writeStream(h, () => {
    throw bug
  })
  expect(() => maskedPoll(h)).toThrow(bug)
  expect(h.log).toEqual([`swap ${MASK}`, "unwatch"])
})

const brokenHandlers = [
  ["a forbidden import during a fork landing", new Error("pending fork landing")],
  ["a failed continuation", new ContinuationFailure("replay diverged")],
] as const

for (const [cause, failure] of brokenHandlers) {
  test(`${cause} in a handler does not become an errno`, () => {
    const h = harness({
      interruptPending: () => true,
      dispatch: () => {
        throw failure
      },
    })
    writeClock(h.view, NEVER_NS)
    expect(() => maskedPoll(h)).toThrow(failure)
    expect(h.log).toEqual([`swap ${MASK}`, "dispatch"])
  })
}

test("a refused restore after a ready wait returns the restore's errno", () => {
  const h = harness({})
  writeClock(h.view, 0n)
  const backend = maskBackend(h)
  backend.restoreTemporaryMask = () => {
    throw new ProcessError(ProcessErrno.INVAL, "mask refused")
  }
  expect(maskedPoll(h, backend)).toBe(-EINVAL)
  expect(h.log).toEqual([`swap ${MASK}`])
})

// On a secondary, each owner reply (the mask swap, or a request a readiness check sends) advances
// the park word the wait sleeps on. Those wakes must not keep it awake, and a signal that comes
// before the sleep must not be slept through.
function secondaryPoll(signalDuringProbe: boolean) {
  const park = new Int32Array(new SharedArrayBuffer(4))
  const ownerReplies = () => Atomics.add(park, 0, 1)
  let signaled = false
  let sleeps = 0
  let skipped = 0
  const h = harness({
    park,
    interruptPending: () => signaled,
    dispatch: handlerRan,
    wait: (word, expected) => {
      if (Atomics.load(word as Int32Array, 0) === expected) sleeps++
      else skipped++
      if (sleeps + skipped > 100) throw new Error("the wait never slept")
      signaled ||= sleeps > 0
    },
  })
  writeStream(h, () => {
    signaled ||= signalDuringProbe
    ownerReplies()
    return idle()
  })
  const backend = maskBackend(h)
  const swap = backend.swapTemporaryMask!
  backend.swapTemporaryMask = (mask) => {
    ownerReplies()
    return swap(mask)
  }
  return { result: maskedPoll(h, backend), sleeps, skipped }
}

test("a secondary's wait sleeps at once though owner replies advance its park word", () => {
  expect(secondaryPoll(false)).toEqual({ result: -EINTR, sleeps: 1, skipped: 0 })
})

test("a signal that reaches a secondary during the readiness check ends the wait unslept", () => {
  expect(secondaryPoll(true)).toEqual({ result: -EINTR, sleeps: 0, skipped: 0 })
})

const plainPoll = (h: PollHarness) => pollOneoff(h.wasi.state, SUBS, OUT, 1, NEVENTS)

test("poll_oneoff returns a ready descriptor and delivers the pending signal after it", () => {
  const h = harness({ interruptPending: () => true, dispatch: handlerRan })
  writeStream(h, readable)
  expect(plainPoll(h)).toBe(SUCCESS)
  expect(h.view.getUint32(NEVENTS, true)).toBe(1)
  expect(h.log).toEqual(["unwatch", "after effect"])
})

test("poll_oneoff of a guest without a dispatcher takes the signal before a ready descriptor", () => {
  const h = harness({ interruptPending: () => true })
  writeStream(h, readable)
  expect(plainPoll(h)).toBe(EINTR)
  expect(h.log).toEqual([])
})

test("a zero-timeout poll with a dispatcher looks for a signal once", () => {
  let looks = 0
  const h = harness({
    interruptPending: () => {
      looks++
      return false
    },
    dispatch: handlerRan,
  })
  writeClock(h.view, 0n)
  expect(plainPoll(h)).toBe(SUCCESS)
  expect(looks).toBe(1)
})

// A guest without a dispatcher learns of the signal only from `EINTR`, so the timeout must not hide
// one that arrives while the wait looks at an idle descriptor.
test("a signal that arrives during an idle check wins over the timeout without a dispatcher", () => {
  let pending = false
  const h = harness({ interruptPending: () => pending })
  writeStream(h, () => {
    pending = true
    return idle()
  })
  writeClock(h.view, 0n, SUBS + SubscriptionRecord.Bytes, CLOCK_USERDATA)
  expect(pollOneoff(h.wasi.state, SUBS, OUT, 2, NEVENTS)).toBe(EINTR)
})

// Another thread claims the signal after the wait saw it pending. No handler runs here, so the
// wait resumes instead of returning EINTR without one.
const pollers = [
  ["poll_oneoff", plainPoll],
  ["ppoll", (h: PollHarness) => maskedPoll(h)],
] as const

for (const [name, poll] of pollers) {
  test(`${name} resumes its wait when another thread took the interrupting signal`, () => {
    let pending = true
    const h = harness({
      interruptPending: () => pending,
      dispatch: () => {
        pending = false
        return {
          kind: SignalDispatchKind.dispatched,
          handlersRun: 0,
          restart: false,
          endsDownload: false,
        }
      },
    })
    writeClock(h.view, 0n)
    expect(poll(h)).toBe(SUCCESS)
    expect(h.log).toContain("dispatch")
    expect(h.view.getUint32(NEVENTS, true)).toBe(1)
    expect(h.view.getBigUint64(OUT, true)).toBe(USERDATA)
    expect(h.view.getUint16(OUT + EventRecord.Error, true)).toBe(SUCCESS)
  })
}
