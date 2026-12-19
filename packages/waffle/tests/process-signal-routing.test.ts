import { afterEach, describe, expect, test } from "bun:test"
import { EINVAL } from "../core/control/errno.js"
import { NO_THREAD_SIGNAL, ParkLaneWord, parkLaneThreadSignal } from "../core/control/park-lane.js"
import { RuntimeSignalMode } from "../core/control/signal-restart.js"
import { controlLoad } from "../proc/control.js"
import { directoryState, directoryWake } from "../proc/directory.js"
import { SigchldCode } from "../proc/directory/admission.js"
import { MAIN_THREAD_ID } from "../proc/directory/arbiter.js"
import type { OwnerRequestLane } from "../proc/owner/lane.js"
import { OwnerControlType, OwnerPageType } from "../proc/owner/message-types.js"
import {
  decodeOwnerRequestFrame,
  encodeOwnerKillPid,
  encodeOwnerSignalDisposition,
  encodeOwnerSetpgid,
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
  encodeOwnerTimerCreate,
  encodeOwnerTimerSettime,
  ItimerWhich,
  SiCode,
  TimerClock,
  TimerNotify,
} from "../proc/owner/timer-codec.js"
import { claimOutcome, readOutcome } from "../proc/outcome.js"
import {
  jobStopSignal,
  SIGNAL_ANY_PENDING,
  SignalMaskHow,
  signalBit,
  takeMaskedPendingSignalWithInfo,
} from "../proc/signals.js"
import { ProcessExitKind, Signal } from "../proc/types.js"
import { laneResult, LEADER_IMAGE, ownerWithThreads, ROOT_KEY } from "./fixtures/owner-thread.ts"
import { eventually } from "./fixtures/relay-lanes.ts"
import { reserveOwnerChild } from "./owner-harness.ts"

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const run of cleanup.splice(0)) run()
})

const bits = (...signals: number[]) => signals.reduce((set, signal) => set | signalBit(signal), 0n)

const USER_INFO = { code: SiCode.SI_USER, pid: 0, uid: 0, value: 0 }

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
  /** The signal that stopped the process, or 0 while it runs. */
  const stopSignal = () => jobStopSignal(controlLoad(row().signals.jobStop!, 0))
  /** Give the process its own group, which its parent keeps from being orphaned. */
  const ownGroup = async () => expect(await ask(f.main, encodeOwnerSetpgid(0, 0))).toBe(0)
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
    stopSignal,
    ownGroup,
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
    // SIGWINCH's default ignores it, but one that every thread blocks stays.
    await t.mask(SignalMaskHow.BLOCK, bits(Signal.SIGWINCH))
    await f.mainMask(SignalMaskHow.BLOCK, bits(Signal.SIGWINCH))
    await f.killProcess(Signal.SIGWINCH)
    expect(f.processPending(Signal.SIGWINCH)).toBe(true)
    await f.dispose(Signal.SIGWINCH, RuntimeSignalMode.HANDLE)
    expect(t.hint()).toBe(NO_THREAD_SIGNAL)
    await t.mask(SignalMaskHow.UNBLOCK, bits(Signal.SIGWINCH))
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

describe("a job-control signal that stays pending on the main image", () => {
  test("advances the directory's wake word, which a main image without a park sleeps on", async () => {
    const f = await threadedProcess(1)
    const t = f.thread(0)
    await f.mainMask(SignalMaskHow.BLOCK, bits(Signal.SIGTSTP))
    const wake = directoryWake(f.leader.directory)
    const wakesOf = async (signal: number) => {
      const before = Atomics.load(wake, 0)
      expect(await f.ask(t.lane, encodeOwnerThreadKill(MAIN_THREAD_ID, signal))).toBe(0)
      return Atomics.load(wake, 0) - before
    }
    // Signal 0 only probes the thread, so its request costs the reply's own wakes.
    const probe = await wakesOf(0)
    expect(await wakesOf(Signal.SIGTSTP)).toBeGreaterThan(probe)
  })
})

describe("an ignored process signal the main image blocks", () => {
  const IGNORED = [
    ["SIGUSR1 under SIG_IGN", Signal.SIGUSR1, RuntimeSignalMode.IGNORE],
    ["SIGCHLD", Signal.SIGCHLD, RuntimeSignalMode.DEFAULT],
    ["SIGWINCH", Signal.SIGWINCH, RuntimeSignalMode.DEFAULT],
    ["SIGURG", Signal.SIGURG, RuntimeSignalMode.DEFAULT],
    ["SIGCONT", Signal.SIGCONT, RuntimeSignalMode.DEFAULT],
  ] as const
  test.each(IGNORED)(
    "%s is dropped once a secondary would take it",
    async (_name, signal, mode) => {
      const f = await threadedProcess(1)
      const t = f.thread(0)
      await f.dispose(signal, mode)
      await f.mainMask(SignalMaskHow.BLOCK, bits(signal))
      expect(await f.killFromLeader(signal)).toBe(0)
      expect(f.processPending(signal)).toBe(false)
      // A handler installed later never sees it.
      await f.dispose(signal, RuntimeSignalMode.HANDLE)
      expect(t.hint()).toBe(NO_THREAD_SIGNAL)
      expect(await t.claim(signal)).toBe(0)
    },
  )

  test("a queued one goes too, and one every thread blocks stays for a sigtimedwait", async () => {
    const f = await threadedProcess(1)
    const t = f.thread(0)
    const set = bits(Signal.SIGUSR1)
    const queue = () => f.ask(f.main, encodeOwnerSigqueue(f.child.pid, Signal.SIGUSR1, 7))
    await f.dispose(Signal.SIGUSR1, RuntimeSignalMode.IGNORE)
    await f.mainMask(SignalMaskHow.BLOCK, set)
    expect(await queue()).toBe(0)
    expect(f.processPending(Signal.SIGUSR1)).toBe(false)
    await t.mask(SignalMaskHow.BLOCK, set)
    expect(await queue()).toBe(0)
    expect(await t.wait(set)).toMatchObject({ claim: { signal: Signal.SIGUSR1 } })
  })
})

/** Every thread blocks `signals`, and each one is pending on the process, sent in that order. */
async function blockedEverywhere(...signals: number[]) {
  const f = await threadedProcess(1)
  const t = f.thread(0)
  const set = bits(...signals)
  await t.mask(SignalMaskHow.BLOCK, set)
  await f.mainMask(SignalMaskHow.BLOCK, set)
  for (const signal of signals) await f.killFromLeader(signal)
  return { f, t, unblockOnThread: () => t.mask(SignalMaskHow.UNBLOCK, set) }
}

type ThreadedProcess = Awaited<ReturnType<typeof threadedProcess>>

/** Make `signal`, already pending from a `kill`, pending a second time from a POSIX timer. */
async function queueFromTimer(f: ThreadedProcess, signal: number) {
  const create = encodeOwnerTimerCreate(TimerClock.MONOTONIC, TimerNotify.SIGNAL, signal, 0, 0)
  const timer = (await f.ask(f.main, create))!
  expect(timer).toBeGreaterThanOrEqual(0)
  const soon = { intervalSec: 0n, intervalNsec: 0, valueSec: 0n, valueNsec: 1_000_000 }
  expect(await f.ask(f.main, encodeOwnerTimerSettime(timer, 0, soon))).toBe(0)
  const cell = () => controlLoad(f.row().signals.signalState, signal)
  await eventually(() => (cell() & SIGNAL_ANY_PENDING) === SIGNAL_ANY_PENDING, true)
}

/** The session leader exits, which leaves no parent to keep the process's group from orphaning. */
function orphanGroup(f: ThreadedProcess) {
  const leader = directoryState(f.leader)
  claimOutcome(leader.signals.outcome, { kind: ProcessExitKind.EXITED, code: 0 })
  f.service.handle({ type: OwnerControlType.RETIRE_IMAGE, key: LEADER_IMAGE })
}

for (const [first, second, winner] of [
  [Signal.SIGHUP, Signal.SIGSEGV, Signal.SIGSEGV],
  [Signal.SIGSYS, Signal.SIGTERM, Signal.SIGSYS],
  [Signal.SIGSYS, Signal.SIGSEGV, Signal.SIGSEGV],
  [Signal.SIGTERM, Signal.SIGHUP, Signal.SIGHUP],
] as const) {
  test(`main unblocks ${first} and ${second}, process ends by ${winner}`, async () => {
    const { f, t } = await blockedEverywhere(first, second)
    expect(await t.pending()).toBe(bits(first, second))
    expect(await f.mainMask(SignalMaskHow.UNBLOCK, bits(first, second))).toBe(0)
    expect(readOutcome(f.row().signals.outcome)).toMatchObject({
      kind: ProcessExitKind.SIGNALED,
      code: winner,
    })
  })

  test(`secondary unblocks private ${first} and ${second}, process ends by ${winner}`, async () => {
    const f = await threadedProcess(1)
    const t = f.thread(0)
    const set = bits(first, second)
    expect(await t.mask(SignalMaskHow.BLOCK, set)).toBe(0)
    for (const signal of [first, second])
      expect(await f.ask(f.main, encodeOwnerThreadKill(MAIN_THREAD_ID + 1, signal))).toBe(0)
    expect(await t.pending()).toBe(set)
    expect(await t.mask(SignalMaskHow.SETMASK, 0n)).toBe(0)
    expect(readOutcome(f.row().signals.outcome)).toMatchObject({
      kind: ProcessExitKind.SIGNALED,
      code: winner,
    })
  })
}

test("main takes its own fatal default before a synchronous signal queued for the process", async () => {
  const f = await threadedProcess(0)
  const set = bits(Signal.SIGSYS, Signal.SIGTERM)
  expect(await f.mainMask(SignalMaskHow.BLOCK, set)).toBe(0)
  expect(await f.ask(f.main, encodeOwnerSigqueue(f.child.pid, Signal.SIGSYS, 42))).toBe(0)
  expect(await f.ask(f.main, encodeOwnerThreadKill(MAIN_THREAD_ID, Signal.SIGTERM))).toBe(0)
  expect(f.processPending(Signal.SIGSYS)).toBe(true)
  expect(f.processPending(Signal.SIGTERM)).toBe(true)
  expect(await f.mainMask(SignalMaskHow.UNBLOCK, set)).toBe(0)
  expect(readOutcome(f.row().signals.outcome)).toMatchObject({
    kind: ProcessExitKind.SIGNALED,
    code: Signal.SIGTERM,
  })
  expect(f.processPending(Signal.SIGSYS)).toBe(false)
  expect(f.processPending(Signal.SIGTERM)).toBe(false)
})

describe("a default that ends or stops the process", () => {
  test("two stop signals unblocked together stop it on the lower one", async () => {
    const { f, unblockOnThread } = await blockedEverywhere(Signal.SIGTTIN, Signal.SIGTSTP)
    await f.ownGroup()
    await unblockOnThread()
    expect(f.stopSignal()).toBe(Signal.SIGTSTP)
    expect(f.processPending(Signal.SIGTSTP)).toBe(false)
    // The other stays pending while the process is stopped, and SIGCONT discards it.
    expect(f.processPending(Signal.SIGTTIN)).toBe(true)
    await f.killFromLeader(Signal.SIGCONT)
    expect(f.stopSignal()).toBe(0)
    expect(f.processPending(Signal.SIGTTIN)).toBe(false)
  })

  test("a fatal signal unblocked with a stop waits for SIGCONT", async () => {
    const { f, unblockOnThread } = await blockedEverywhere(Signal.SIGXCPU, Signal.SIGTSTP)
    await f.ownGroup()
    await unblockOnThread()
    expect(f.stopSignal()).toBe(Signal.SIGTSTP)
    expect(readOutcome(f.row().signals.outcome)).toBeNull()
    expect(f.processPending(Signal.SIGXCPU)).toBe(true)
    await f.killFromLeader(Signal.SIGCONT)
    expect(readOutcome(f.row().signals.outcome)).toMatchObject({
      kind: ProcessExitKind.SIGNALED,
      code: Signal.SIGXCPU,
    })
  })

  test("a caught signal unblocked with a stop is routed after the stop", async () => {
    const { f, t, unblockOnThread } = await blockedEverywhere(Signal.SIGUSR2, Signal.SIGTSTP)
    await f.ownGroup()
    await f.dispose(Signal.SIGUSR2, RuntimeSignalMode.HANDLE)
    const noticed = f.notices().length
    await unblockOnThread()
    expect(f.noticesSince(noticed).map((m) => m.signal)).toEqual([Signal.SIGTSTP, Signal.SIGUSR2])
    expect(f.stopSignal()).toBe(Signal.SIGTSTP)
    expect(t.hint()).toBe(Signal.SIGUSR2)
  })

  test("a stop withdrawn when the group is orphaned lets the held signal act", async () => {
    const { f, unblockOnThread } = await blockedEverywhere(Signal.SIGXCPU, Signal.SIGTSTP)
    await f.ownGroup()
    await unblockOnThread()
    expect(f.stopSignal()).toBe(Signal.SIGTSTP)
    orphanGroup(f)
    expect(f.stopSignal()).toBe(0)
    expect(readOutcome(f.row().signals.outcome)).toMatchObject({ code: Signal.SIGXCPU })
  })

  test("a stop an orphaned group suppresses leaves the next signal to act", async () => {
    const { f, unblockOnThread } = await blockedEverywhere(Signal.SIGXCPU, Signal.SIGTSTP)
    await unblockOnThread()
    expect(f.stopSignal()).toBe(0)
    expect(readOutcome(f.row().signals.outcome)).toMatchObject({ code: Signal.SIGXCPU })
  })

  test("a stop an orphaned group suppresses takes every pending delivery with it", async () => {
    const { f, t, unblockOnThread } = await blockedEverywhere(Signal.SIGTSTP)
    await queueFromTimer(f, Signal.SIGTSTP)
    await unblockOnThread()
    expect(f.stopSignal()).toBe(0)
    expect(f.processPending(Signal.SIGTSTP)).toBe(false)
    // A handler installed later never sees one.
    await f.dispose(Signal.SIGTSTP, RuntimeSignalMode.HANDLE)
    expect(t.hint()).toBe(NO_THREAD_SIGNAL)
  })

  test("a withdrawn stop lets the next stop act with every pending delivery", async () => {
    const { f, t, unblockOnThread } = await blockedEverywhere(Signal.SIGTTIN, Signal.SIGTSTP)
    await queueFromTimer(f, Signal.SIGTTIN)
    await f.ownGroup()
    await unblockOnThread()
    expect(f.stopSignal()).toBe(Signal.SIGTSTP)
    expect(f.processPending(Signal.SIGTTIN)).toBe(true)
    orphanGroup(f)
    expect(f.stopSignal()).toBe(0)
    expect(f.processPending(Signal.SIGTTIN)).toBe(false)
    await f.dispose(Signal.SIGTTIN, RuntimeSignalMode.HANDLE)
    expect(t.hint()).toBe(NO_THREAD_SIGNAL)
  })

  test("a suppressed stop leaves a thread_kill to the main image pending there", async () => {
    const f = await threadedProcess(1)
    const t = f.thread(0)
    // Main blocks SIGTSTP and the thread does not, so the `kill` acts as it is sent.
    await f.mainMask(SignalMaskHow.BLOCK, bits(Signal.SIGTSTP))
    await f.ask(f.main, encodeOwnerThreadKill(MAIN_THREAD_ID, Signal.SIGTSTP))
    await f.killFromLeader(Signal.SIGTSTP)
    expect(f.stopSignal()).toBe(0)
    expect(f.processPending(Signal.SIGTSTP)).toBe(true)
    await f.dispose(Signal.SIGTSTP, RuntimeSignalMode.HANDLE)
    expect(t.hint()).toBe(NO_THREAD_SIGNAL)
    expect(f.processPending(Signal.SIGTSTP)).toBe(true)
  })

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
    // Nothing pending is an empty reply. It advances the caller's park word exactly once, which
    // the caller's `sigtimedwait` counts on to sleep on the word it read before asking.
    const park = t.park()
    expect(await t.wait(set)).toEqual({ result: 0, claim: undefined })
    expect(t.park()).toBe(park + 1)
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
