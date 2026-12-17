import { afterEach, describe, expect, test } from "bun:test"
import { EINVAL } from "../core/control/errno.js"
import { NO_THREAD_SIGNAL, ParkLaneWord, parkLaneThreadSignal } from "../core/control/park-lane.js"
import { RuntimeSignalMode } from "../core/control/signal-restart.js"
import { controlLoad } from "../proc/control.js"
import { directoryState } from "../proc/directory.js"
import { SigchldCode } from "../proc/directory/admission.js"
import { MAIN_THREAD_ID } from "../proc/directory/arbiter.js"
import type { OwnerRequestLane } from "../proc/owner/lane.js"
import { OwnerControlType, OwnerPageType } from "../proc/owner/message-types.js"
import {
  decodeOwnerRequestFrame,
  encodeOwnerKillPid,
  encodeOwnerSignalDisposition,
  encodeOwnerSignalMask,
  encodeOwnerSigqueue,
  OwnerRequestKind,
} from "../proc/owner/request-codec.js"
import {
  decodeThreadSignalWaitReply,
  encodeOwnerThreadExit,
  encodeOwnerThreadKill,
  encodeOwnerThreadSignalPending,
  encodeOwnerThreadSignalWait,
  encodeThreadSignalWaitReply,
} from "../proc/owner/thread-codec.js"
import {
  decodeClaimQueuedSignalReply,
  encodeClaimQueuedSignalReply,
  encodeOwnerClaimQueuedSignal,
  encodeOwnerItimerSet,
  ItimerWhich,
  SiCode,
} from "../proc/owner/timer-codec.js"
import { claimOutcome, readOutcome } from "../proc/outcome.js"
import {
  SIGNAL_ANY_PENDING,
  SignalMaskHow,
  signalBit,
  takeMaskedPendingSignalWithInfo,
} from "../proc/signals.js"
import { ProcessExitKind, Signal } from "../proc/types.js"
import { laneResult, ownerWithThreads, ROOT_KEY } from "./fixtures/owner-thread.ts"
import { eventually } from "./fixtures/relay-lanes.ts"
import { reserveOwnerChild } from "./owner-harness.ts"

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const run of cleanup.splice(0)) run()
})

const bits = (...signals: number[]) => signals.reduce((set, signal) => set | signalBit(signal), 0n)

const USER_INFO = { code: SiCode.SI_USER, pid: 0, status: 0 }

async function threadedProcess(threads: number) {
  const f = await ownerWithThreads(cleanup, threads)
  const row = () => directoryState(f.child)
  const ask = (lane: OwnerRequestLane, body: Uint8Array) => laneResult(lane, lane.publish(body))
  const answer = async (lane: OwnerRequestLane, body: Uint8Array) => {
    const id = lane.publish(body)
    const result = await laneResult(lane, id)
    return { result, bytes: lane.reply(id) }
  }
  const dispose = (signal: number, mode: number) =>
    ask(f.main, encodeOwnerSignalDisposition(signal, mode))
  const mainMask = (how: number, set: bigint) => ask(f.main, encodeOwnerSignalMask(how, set))
  const killProcess = (signal: number) => ask(f.main, encodeOwnerKillPid(f.child.pid, signal))
  /** `kill` from the session leader, which outlives a signal that ends the process. */
  const killFromLeader = (signal: number) =>
    ask(f.leaderLane, encodeOwnerKillPid(f.child.pid, signal))
  const thread = (index: number) => {
    const secondary = f.secondaries[index]!
    const hint = parkLaneThreadSignal(secondary.parkLane)
    const park = new Int32Array(secondary.parkLane, ParkLaneWord.PARK * 4, 1)
    const claim = async (signal: number) => {
      const { result, bytes } = await answer(secondary.lane, encodeOwnerClaimQueuedSignal(signal))
      return result === 1 ? decodeClaimQueuedSignalReply(bytes) : result
    }
    const wait = async (set: bigint) => {
      const { result, bytes } = await answer(secondary.lane, encodeOwnerThreadSignalWait(set))
      return { result, claim: decodeThreadSignalWaitReply(bytes) }
    }
    const pending = async () => {
      const { bytes } = await answer(secondary.lane, encodeOwnerThreadSignalPending())
      return new DataView(bytes.buffer, bytes.byteOffset, 8).getBigUint64(0, true)
    }
    return {
      ...secondary,
      hint: () => Atomics.load(hint, 0),
      park: () => Atomics.load(park, 0),
      claim,
      wait,
      pending,
      mask: (how: number, set: bigint) => ask(secondary.lane, encodeOwnerSignalMask(how, set)),
    }
  }
  const processPending = (signal: number) =>
    (controlLoad(row().signals.signalState, signal) & SIGNAL_ANY_PENDING) !== 0
  const notices = () => f.pages.filter((m) => m.type === OwnerPageType.SIGNAL_NOTICE)
  const noticesSince = (count: number) => notices().slice(count)
  return {
    ...f,
    row,
    ask,
    dispose,
    mainMask,
    killProcess,
    killFromLeader,
    thread,
    processPending,
    notices,
    noticesSince,
  }
}

describe("the THREAD_SIGNAL_WAIT frame and the claim reply", () => {
  test("the wait set and both reply kinds round-trip", () => {
    const set = bits(Signal.SIGUSR1, 64)
    expect(decodeOwnerRequestFrame(encodeOwnerThreadSignalWait(set))).toEqual({
      kind: OwnerRequestKind.THREAD_SIGNAL_WAIT,
      set,
    })
    const frame = encodeOwnerThreadSignalWait(set)
    expect(() => decodeOwnerRequestFrame(frame, frame.length - 1)).toThrow("malformed")
    const child = { code: SigchldCode.CLD_EXITED, pid: 12, status: 3 }
    expect(decodeClaimQueuedSignalReply(encodeClaimQueuedSignalReply(child))).toEqual(child)
    const queued = { code: SiCode.SI_QUEUE, pid: 7, uid: 0, value: -5 }
    const reply = encodeThreadSignalWaitReply({ signal: Signal.SIGUSR2, info: queued })
    expect(decodeThreadSignalWaitReply(reply)).toEqual({ signal: Signal.SIGUSR2, info: queued })
    expect(decodeThreadSignalWaitReply(new Uint8Array(0))).toBeUndefined()
  })
})

describe("a process-directed caught signal", () => {
  test("goes to the main image first, else to the first secondary that leaves it unblocked", async () => {
    const f = await threadedProcess(2)
    const [a, b] = [f.thread(0), f.thread(1)]
    await f.dispose(Signal.SIGUSR1, RuntimeSignalMode.HANDLE)
    await f.killProcess(Signal.SIGUSR1)
    expect([a.hint(), b.hint()]).toEqual([NO_THREAD_SIGNAL, NO_THREAD_SIGNAL])
    expect(await b.claim(Signal.SIGUSR1)).toBe(0)
    expect(f.processPending(Signal.SIGUSR1)).toBe(true)

    // The main image blocks it: the first secondary that does not takes it, and is woken.
    await a.mask(SignalMaskHow.BLOCK, bits(Signal.SIGUSR1))
    const park = b.park()
    await f.mainMask(SignalMaskHow.BLOCK, bits(Signal.SIGUSR1))
    expect([a.hint(), b.hint()]).toEqual([NO_THREAD_SIGNAL, Signal.SIGUSR1])
    expect(b.park()).toBeGreaterThan(park)
    expect(await a.claim(Signal.SIGUSR1)).toBe(0)
    expect(await b.claim(Signal.SIGUSR1)).toEqual(USER_INFO)
    expect(f.processPending(Signal.SIGUSR1)).toBe(false)
    expect(b.hint()).toBe(NO_THREAD_SIGNAL)
  })

  test("a send while only a secondary leaves it unblocked wakes that secondary", async () => {
    const f = await threadedProcess(1)
    const t = f.thread(0)
    await f.dispose(Signal.SIGUSR2, RuntimeSignalMode.HANDLE)
    await f.mainMask(SignalMaskHow.BLOCK, bits(Signal.SIGUSR2))
    const park = t.park()
    expect(await f.killProcess(Signal.SIGUSR2)).toBe(0)
    expect(t.hint()).toBe(Signal.SIGUSR2)
    expect(t.park()).toBeGreaterThan(park)
    // A second send of the pending signal wakes the receiver again and queues nothing.
    const again = t.park()
    expect(await f.killProcess(Signal.SIGUSR2)).toBe(0)
    expect(t.park()).toBeGreaterThan(again)
    expect(await t.claim(Signal.SIGUSR2)).toEqual(USER_INFO)
    expect(await t.claim(Signal.SIGUSR2)).toBe(0)
  })

  test("follows mask changes on every thread in both directions", async () => {
    const f = await threadedProcess(1)
    const t = f.thread(0)
    await f.dispose(Signal.SIGUSR1, RuntimeSignalMode.HANDLE)
    await f.mainMask(SignalMaskHow.BLOCK, bits(Signal.SIGUSR1))
    await t.mask(SignalMaskHow.BLOCK, bits(Signal.SIGUSR1))
    await f.killProcess(Signal.SIGUSR1)
    expect(t.hint()).toBe(NO_THREAD_SIGNAL)
    expect(await t.pending()).toBe(bits(Signal.SIGUSR1))
    // The secondary unblocks it: it is woken with the hint.
    const park = t.park()
    await t.mask(SignalMaskHow.UNBLOCK, bits(Signal.SIGUSR1))
    expect(t.hint()).toBe(Signal.SIGUSR1)
    expect(t.park()).toBeGreaterThan(park)
    // Blocking it again withdraws the hint.
    await t.mask(SignalMaskHow.BLOCK, bits(Signal.SIGUSR1))
    expect(t.hint()).toBe(NO_THREAD_SIGNAL)
    await t.mask(SignalMaskHow.SETMASK, 0n)
    expect(t.hint()).toBe(Signal.SIGUSR1)
    // The main image unblocks it: the main image takes it, and the secondary's hint is gone.
    await f.mainMask(SignalMaskHow.UNBLOCK, bits(Signal.SIGUSR1))
    expect(t.hint()).toBe(NO_THREAD_SIGNAL)
    expect(await t.claim(Signal.SIGUSR1)).toBe(0)
    expect(f.processPending(Signal.SIGUSR1)).toBe(true)
  })

  test("a handler installed for a blocked pending signal routes it", async () => {
    const f = await threadedProcess(1)
    const t = f.thread(0)
    // SIGWINCH's default ignores it, but a blocked pending one stays.
    await f.mainMask(SignalMaskHow.BLOCK, bits(Signal.SIGWINCH))
    await f.killProcess(Signal.SIGWINCH)
    expect(f.processPending(Signal.SIGWINCH)).toBe(true)
    expect(t.hint()).toBe(NO_THREAD_SIGNAL)
    await f.dispose(Signal.SIGWINCH, RuntimeSignalMode.HANDLE)
    expect(t.hint()).toBe(Signal.SIGWINCH)
    // Going back to the default withdraws it again.
    await f.dispose(Signal.SIGWINCH, RuntimeSignalMode.DEFAULT)
    expect(t.hint()).toBe(NO_THREAD_SIGNAL)
  })

  test("a sigqueue delivery carries its siginfo to the secondary", async () => {
    const f = await threadedProcess(1)
    const t = f.thread(0)
    await f.dispose(Signal.SIGUSR1, RuntimeSignalMode.HANDLE)
    await f.mainMask(SignalMaskHow.BLOCK, bits(Signal.SIGUSR1))
    expect(await f.ask(f.main, encodeOwnerSigqueue(f.child.pid, Signal.SIGUSR1, 42))).toBe(0)
    expect(t.hint()).toBe(Signal.SIGUSR1)
    expect(await t.claim(Signal.SIGUSR1)).toEqual({
      code: SiCode.SI_QUEUE,
      pid: f.row().processIdentity.pid,
      uid: expect.any(Number),
      value: 42,
    })
    expect(f.processPending(Signal.SIGUSR1)).toBe(false)
  })

  test("a thread_kill to the main image is never routed to a secondary", async () => {
    const f = await threadedProcess(1)
    const t = f.thread(0)
    await f.dispose(Signal.SIGUSR1, RuntimeSignalMode.HANDLE)
    await f.mainMask(SignalMaskHow.BLOCK, bits(Signal.SIGUSR1))
    expect(await f.ask(t.lane, encodeOwnerThreadKill(MAIN_THREAD_ID, Signal.SIGUSR1))).toBe(0)
    expect(f.processPending(Signal.SIGUSR1)).toBe(true)
    expect(t.hint()).toBe(NO_THREAD_SIGNAL)
    expect(await t.claim(Signal.SIGUSR1)).toBe(0)
    await t.mask(SignalMaskHow.BLOCK, bits(Signal.SIGUSR1))
    expect(await t.pending()).toBe(0n)
    expect((await t.wait(bits(Signal.SIGUSR1))).result).toBe(0)
    expect(f.processPending(Signal.SIGUSR1)).toBe(true)
  })

  test("a single-threaded process takes a thread_kill to its main image", async () => {
    const f = await threadedProcess(0)
    await f.dispose(Signal.SIGUSR1, RuntimeSignalMode.HANDLE)
    await f.mainMask(SignalMaskHow.BLOCK, bits(Signal.SIGUSR1))
    expect(await f.ask(f.main, encodeOwnerThreadKill(MAIN_THREAD_ID, Signal.SIGUSR1))).toBe(0)
    expect(f.processPending(Signal.SIGUSR1)).toBe(true)
  })

  test("a claim racing the main image's take finds nothing and drops the hint", async () => {
    const f = await threadedProcess(1)
    const t = f.thread(0)
    await f.dispose(Signal.SIGUSR1, RuntimeSignalMode.HANDLE)
    await f.mainMask(SignalMaskHow.BLOCK, bits(Signal.SIGUSR1))
    await f.killProcess(Signal.SIGUSR1)
    expect(t.hint()).toBe(Signal.SIGUSR1)
    // The main image's sigtimedwait takes it from the cells with no owner turn.
    const { signalState, interrupt } = f.row().signals
    const taken = takeMaskedPendingSignalWithInfo(signalState, bits(Signal.SIGUSR1), interrupt)
    expect(taken.signal).toBe(Signal.SIGUSR1)
    expect(await t.claim(Signal.SIGUSR1)).toBe(0)
    expect(t.hint()).toBe(NO_THREAD_SIGNAL)
  })

  test("moves to the next secondary when its receiver exits or retires", async () => {
    const f = await threadedProcess(3)
    const [a, b, c] = [f.thread(0), f.thread(1), f.thread(2)]
    await f.dispose(Signal.SIGUSR1, RuntimeSignalMode.HANDLE)
    await c.mask(SignalMaskHow.BLOCK, bits(Signal.SIGUSR1))
    await f.mainMask(SignalMaskHow.BLOCK, bits(Signal.SIGUSR1))
    await f.killProcess(Signal.SIGUSR1)
    expect([a.hint(), b.hint(), c.hint()]).toEqual([
      Signal.SIGUSR1,
      NO_THREAD_SIGNAL,
      NO_THREAD_SIGNAL,
    ])
    const park = b.park()
    const noticed = f.notices().length
    expect(await f.ask(a.lane, encodeOwnerThreadExit())).toBe(0)
    expect(b.hint()).toBe(Signal.SIGUSR1)
    expect(b.park()).toBeGreaterThan(park)
    // Only the page ends a supervised memory wait: the owner tells it.
    expect(f.notices().slice(noticed)).toEqual([
      expect.objectContaining({ pids: [f.child.pid], fatalPids: [], signal: Signal.SIGUSR1 }),
    ])
    f.service.handle({ type: OwnerControlType.RETIRE_IMAGE, key: b.key })
    expect(c.hint()).toBe(NO_THREAD_SIGNAL)
    expect(f.processPending(Signal.SIGUSR1)).toBe(true)
    await c.mask(SignalMaskHow.SETMASK, 0n)
    expect(await c.claim(Signal.SIGUSR1)).toEqual(USER_INFO)
  })
})

describe("a process signal published outside a kill", () => {
  test("a child's exit reaches the secondary that leaves SIGCHLD unblocked", async () => {
    const f = await threadedProcess(1)
    const t = f.thread(0)
    await f.dispose(Signal.SIGCHLD, RuntimeSignalMode.HANDLE)
    // Main blocks it, so the owner fences SIGCHLD while the exit confirms.
    await f.mainMask(SignalMaskHow.BLOCK, bits(Signal.SIGCHLD))
    const grandchild = reserveOwnerChild(f.child)
    const exited = directoryState(grandchild)
    claimOutcome(exited.signals.outcome, { kind: ProcessExitKind.EXITED, code: 3 })
    const noticed = f.notices().length
    f.service.handle({
      type: OwnerControlType.CONFIRM_PROCESS,
      id: 1,
      root: ROOT_KEY,
      slot: grandchild.slot,
      pid: grandchild.pid,
    })
    expect(t.hint()).toBe(Signal.SIGCHLD)
    expect(f.noticesSince(noticed)).toContainEqual(
      expect.objectContaining({ pids: [f.child.pid], fatalPids: [], signal: Signal.SIGCHLD }),
    )
    expect(await t.claim(Signal.SIGCHLD)).toEqual({
      code: SigchldCode.CLD_EXITED,
      pid: exited.processIdentity.pid,
      status: 3,
    })
  })

  test("an ITIMER_REAL expiry reaches the secondary, and the page hears of it", async () => {
    const f = await threadedProcess(1)
    const t = f.thread(0)
    await f.dispose(Signal.SIGALRM, RuntimeSignalMode.HANDLE)
    await f.mainMask(SignalMaskHow.BLOCK, bits(Signal.SIGALRM))
    const noticed = f.notices().length
    const oneShot = { intervalSec: 0n, intervalUsec: 0n, valueSec: 0n, valueUsec: 1_000n }
    expect(await f.ask(f.main, encodeOwnerItimerSet(ItimerWhich.REAL, oneShot))).toBe(0)
    await eventually(() => t.hint(), Signal.SIGALRM)
    // Only the page ends a supervised memory wait the secondary may be in.
    expect(f.noticesSince(noticed)).toContainEqual(
      expect.objectContaining({ pids: [f.child.pid], fatalPids: [], signal: Signal.SIGALRM }),
    )
  })
})

describe("a job-control signal sent to the main image", () => {
  test("stays the main image's while it blocks it, after its send-time effects", async () => {
    const f = await threadedProcess(1)
    const t = f.thread(0)
    await f.dispose(Signal.SIGTSTP, RuntimeSignalMode.HANDLE)
    await f.dispose(Signal.SIGCONT, RuntimeSignalMode.HANDLE)
    await f.mainMask(SignalMaskHow.BLOCK, bits(Signal.SIGTSTP, Signal.SIGCONT))
    expect(await f.ask(t.lane, encodeOwnerThreadKill(MAIN_THREAD_ID, Signal.SIGTSTP))).toBe(0)
    expect(f.processPending(Signal.SIGTSTP)).toBe(true)
    expect(t.hint()).toBe(NO_THREAD_SIGNAL)
    expect(await t.claim(Signal.SIGTSTP)).toBe(0)
    // SIGCONT discards the pending stop signal and stays the main image's too.
    expect(await f.ask(t.lane, encodeOwnerThreadKill(MAIN_THREAD_ID, Signal.SIGCONT))).toBe(0)
    expect(f.processPending(Signal.SIGTSTP)).toBe(false)
    expect(f.processPending(Signal.SIGCONT)).toBe(true)
    expect(t.hint()).toBe(NO_THREAD_SIGNAL)
    expect((await t.wait(bits(Signal.SIGTSTP, Signal.SIGCONT))).result).toBe(0)
    expect(f.processPending(Signal.SIGCONT)).toBe(true)
  })
})

describe("a default that ends or stops the process", () => {
  test("acts once a secondary leaves its signal unblocked, though main blocks it", async () => {
    const f = await threadedProcess(1)
    await f.mainMask(SignalMaskHow.BLOCK, bits(Signal.SIGTERM))
    const noticed = f.notices().length
    expect(await f.killFromLeader(Signal.SIGTERM)).toBe(0)
    expect(readOutcome(f.row().signals.outcome)).toMatchObject({
      kind: ProcessExitKind.SIGNALED,
      code: Signal.SIGTERM,
    })
    const pageHears = () => f.noticesSince(noticed).some((m) => m.fatalPids.includes(f.child.pid))
    await eventually(pageHears, true)
  })

  test("a stop signal is taken for the process, not left pending", async () => {
    const f = await threadedProcess(1)
    await f.mainMask(SignalMaskHow.BLOCK, bits(Signal.SIGTSTP))
    expect(await f.killFromLeader(Signal.SIGTSTP)).toBe(0)
    expect(f.processPending(Signal.SIGTSTP)).toBe(false)
    expect(readOutcome(f.row().signals.outcome)).toBeNull()
  })

  test("waits while every thread blocks it, and acts when one unblocks it", async () => {
    const f = await threadedProcess(1)
    const t = f.thread(0)
    await t.mask(SignalMaskHow.BLOCK, bits(Signal.SIGTERM))
    await f.mainMask(SignalMaskHow.BLOCK, bits(Signal.SIGTERM))
    expect(await f.killFromLeader(Signal.SIGTERM)).toBe(0)
    expect(f.processPending(Signal.SIGTERM)).toBe(true)
    expect(readOutcome(f.row().signals.outcome)).toBeNull()
    await t.mask(SignalMaskHow.UNBLOCK, bits(Signal.SIGTERM))
    expect(readOutcome(f.row().signals.outcome)).toMatchObject({
      kind: ProcessExitKind.SIGNALED,
      code: Signal.SIGTERM,
    })
  })
})

describe("THREAD_SIGNAL_WAIT", () => {
  test("takes the thread's own signal first, then the process's, whatever the masks", async () => {
    const f = await threadedProcess(1)
    const t = f.thread(0)
    const set = bits(Signal.SIGUSR1, Signal.SIGUSR2)
    await t.mask(SignalMaskHow.BLOCK, set)
    await f.mainMask(SignalMaskHow.BLOCK, set)
    // Nothing pending is an empty reply.
    expect(await t.wait(set)).toEqual({ result: 0, claim: undefined })
    await f.killProcess(Signal.SIGUSR1)
    await f.ask(f.main, encodeOwnerThreadKill(2, Signal.SIGUSR2))
    expect(await t.pending()).toBe(set)
    expect(await t.wait(set)).toEqual({
      result: 1,
      claim: {
        signal: Signal.SIGUSR2,
        info: {
          code: SiCode.SI_TKILL,
          pid: f.row().processIdentity.pid,
          uid: expect.any(Number),
          value: 0,
        },
      },
    })
    expect(await t.wait(set)).toEqual({
      result: 1,
      claim: { signal: Signal.SIGUSR1, info: USER_INFO },
    })
    expect(f.processPending(Signal.SIGUSR1)).toBe(false)
    expect(await t.wait(set)).toEqual({ result: 0, claim: undefined })
  })

  test("a process signal every thread blocks wakes a secondary waiting for it", async () => {
    const f = await threadedProcess(1)
    const t = f.thread(0)
    // SIGUSR1 keeps its terminating default: a sigwait needs no handler.
    await f.mainMask(SignalMaskHow.BLOCK, bits(Signal.SIGUSR1))
    await t.mask(SignalMaskHow.BLOCK, bits(Signal.SIGUSR1))
    const park = t.park()
    expect(await f.killProcess(Signal.SIGUSR1)).toBe(0)
    expect(t.park()).toBeGreaterThan(park)
    expect(t.hint()).toBe(NO_THREAD_SIGNAL)
    expect(await t.wait(bits(Signal.SIGUSR1))).toEqual({
      result: 1,
      claim: { signal: Signal.SIGUSR1, info: USER_INFO },
    })
  })

  test("takes only signals in its set, and only on a secondary", async () => {
    const f = await threadedProcess(1)
    const t = f.thread(0)
    await t.mask(SignalMaskHow.BLOCK, bits(Signal.SIGUSR1))
    await f.mainMask(SignalMaskHow.BLOCK, bits(Signal.SIGUSR1))
    await f.killProcess(Signal.SIGUSR1)
    expect((await t.wait(bits(Signal.SIGUSR2))).result).toBe(0)
    expect(f.processPending(Signal.SIGUSR1)).toBe(true)
    expect(await f.ask(f.main, encodeOwnerThreadSignalWait(bits(Signal.SIGUSR1)))).toBe(-EINVAL)
    expect(f.processPending(Signal.SIGUSR1)).toBe(true)
  })
})
