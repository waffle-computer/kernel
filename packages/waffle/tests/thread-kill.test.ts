import { afterEach, describe, expect, test } from "bun:test"
import { EINVAL, ENOSYS, ESRCH } from "../core/control/errno.js"
import {
  NO_THREAD_SIGNAL,
  PARK_LANE_BYTES,
  ParkLaneWord,
  parkLaneThreadSignal,
} from "../core/control/park-lane.js"
import { RuntimeSignalMode } from "../core/control/signal-restart.js"
import { DescriptorTable } from "../core/descriptors.js"
import { ProcessABI, type ProcessService } from "../proc/abi.js"
import { controlLoad } from "../proc/control.js"
import { directoryState } from "../proc/directory.js"
import { MAIN_THREAD_ID, selectArbiterExit, THREAD_ID_LIMIT } from "../proc/directory/arbiter.js"
import type { OwnerRequestLane } from "../proc/owner/lane.js"
import { OwnerControlType, OwnerPageType } from "../proc/owner/message-types.js"
import {
  decodeOwnerRequestFrame,
  encodeOwnerKillPid,
  encodeOwnerSetpgid,
  encodeOwnerSignalDisposition,
  encodeOwnerSignalMask,
  OwnerRequestKind,
} from "../proc/owner/request-codec.js"
import {
  encodeOwnerThreadExit,
  encodeOwnerThreadKill,
  encodeOwnerThreadSignalPending,
  encodeOwnerThreadSpawn,
} from "../proc/owner/thread-codec.js"
import {
  decodeClaimQueuedSignalReply,
  encodeOwnerClaimQueuedSignal,
  SiCode,
} from "../proc/owner/timer-codec.js"
import { outcomeWord, readOutcome } from "../proc/outcome.js"
import {
  createSignalState,
  jobStopSignal,
  SIGNAL_ANY_PENDING,
  SIGNAL_QUEUED_PENDING,
  SignalMaskHow,
  type SignalTransport,
  threadSignalPending,
} from "../proc/signals.js"
import { ProcessExitKind, Signal } from "../proc/types.js"
import { laneResult, ownerWithThreads } from "./fixtures/owner-thread.ts"
import { TestVfs } from "./vfs-test-fs.ts"

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const run of cleanup.splice(0)) run()
})

const bit = (...signals: number[]) =>
  signals.reduce((set, signal) => set | (1n << BigInt(signal - 1)), 0n)

async function threadedProcess(threads = 1) {
  const f = await ownerWithThreads(cleanup, threads)
  const row = () => directoryState(f.child)
  const ask = (lane: OwnerRequestLane, body: Uint8Array) => laneResult(lane, lane.publish(body))
  /** Claim the signal the hint names, as a secondary's `claim_signal` does. */
  const claimHinted = async (lane: OwnerRequestLane, hint: Int32Array) => {
    const signal = Atomics.load(hint, 0)
    if (signal === NO_THREAD_SIGNAL) return 0
    const id = lane.publish(encodeOwnerClaimQueuedSignal(signal))
    if ((await laneResult(lane, id)) !== 1) return 0
    expect(decodeClaimQueuedSignalReply(lane.reply(id))).toEqual({
      code: SiCode.SI_TKILL,
      pid: row().processIdentity.pid,
      uid: expect.any(Number),
      value: 0,
    })
    return signal
  }
  const reply = async (lane: OwnerRequestLane, body: Uint8Array) => {
    const id = lane.publish(body)
    const result = await laneResult(lane, id)
    const bytes = lane.reply(id)
    const value = new DataView(bytes.buffer, bytes.byteOffset, 8).getBigUint64(0, true)
    return { result, value }
  }
  const kill = (lane: OwnerRequestLane, local: number, signal: number) =>
    ask(lane, encodeOwnerThreadKill(local, signal))
  const dispose = (signal: number, mode: number) =>
    ask(f.main, encodeOwnerSignalDisposition(signal, mode))
  const thread = (index = 0) => {
    const secondary = f.secondaries[index]!
    const hint = parkLaneThreadSignal(secondary.parkLane)
    const park = new Int32Array(secondary.parkLane, ParkLaneWord.PARK * 4, 1)
    return {
      ...secondary,
      hint: () => Atomics.load(hint, 0),
      park: () => Atomics.load(park, 0),
      claim: () => claimHinted(secondary.lane, hint),
      claimSignal: (signal: number, allowBlocked = false) =>
        ask(secondary.lane, encodeOwnerClaimQueuedSignal(signal, allowBlocked)),
      pending: async () => (await reply(secondary.lane, encodeOwnerThreadSignalPending())).value,
      mask: (how: number, set?: bigint) => reply(secondary.lane, encodeOwnerSignalMask(how, set)),
    }
  }
  const processPending = (signal: number) =>
    (controlLoad(row().signals.signalState, signal) & SIGNAL_ANY_PENDING) !== 0
  const notices = () => f.pages.filter((m) => m.type === OwnerPageType.SIGNAL_NOTICE)
  return { ...f, row, ask, kill, dispose, thread, processPending, notices }
}

describe("thread_kill frames", () => {
  test("the selector and signal round-trip; pending carries no argument", () => {
    expect(decodeOwnerRequestFrame(encodeOwnerThreadKill(2, Signal.SIGUSR1))).toEqual({
      kind: OwnerRequestKind.THREAD_KILL,
      selector: 2,
      signal: Signal.SIGUSR1,
      code: SiCode.SI_TKILL,
    })
    const written = encodeOwnerThreadKill(MAIN_THREAD_ID, Signal.SIGPIPE, SiCode.SI_USER)
    expect(decodeOwnerRequestFrame(written)).toMatchObject({ code: SiCode.SI_USER })
    expect(decodeOwnerRequestFrame(encodeOwnerThreadKill(-1, -5))).toEqual({
      kind: OwnerRequestKind.THREAD_KILL,
      selector: 0xffffffff,
      signal: -5,
      code: SiCode.SI_TKILL,
    })
    expect(decodeOwnerRequestFrame(encodeOwnerThreadSignalPending())).toEqual({
      kind: OwnerRequestKind.THREAD_SIGNAL_PENDING,
    })
    const frame = encodeOwnerThreadKill(2, 10)
    expect(() => decodeOwnerRequestFrame(frame, frame.length - 1)).toThrow("malformed")
    frame[frame.length - 1] = 1
    expect(() => decodeOwnerRequestFrame(frame)).toThrow("malformed")
    const pending = encodeOwnerThreadSignalPending()
    pending[2] = 1
    expect(() => decodeOwnerRequestFrame(pending)).toThrow("malformed")
  })
})

describe("the owner's thread_kill", () => {
  test("a caught signal waits in the thread's own set, sets its hint and wakes it once", async () => {
    const f = await threadedProcess()
    const t = f.thread()
    expect(await f.dispose(Signal.SIGUSR1, RuntimeSignalMode.HANDLE)).toBe(0)
    const park = t.park()
    const noticed = f.notices().length
    expect(await f.kill(f.main, 2, Signal.SIGUSR1)).toBe(0)
    expect(t.hint()).toBe(Signal.SIGUSR1)
    expect(t.park()).toBeGreaterThan(park)
    expect(f.notices().slice(noticed)).toEqual([
      expect.objectContaining({ pids: [f.child.pid], fatalPids: [], signal: Signal.SIGUSR1 }),
    ])
    // The process cells never see it: the main image has nothing to take.
    expect(f.processPending(Signal.SIGUSR1)).toBe(false)
    expect(await t.pending()).toBe(0n)
    // A second send of a pending signal does not queue it twice.
    expect(await f.kill(f.thread().lane, 2, Signal.SIGUSR1)).toBe(0)
    expect(await t.claim()).toBe(Signal.SIGUSR1)
    expect(t.hint()).toBe(NO_THREAD_SIGNAL)
    // No phantom redelivery: the claim removed it, and restoring a mask cannot bring it back.
    expect((await t.mask(SignalMaskHow.BLOCK, bit(Signal.SIGUSR1))).result).toBe(0)
    expect((await t.mask(SignalMaskHow.SETMASK, 0n)).value).toBe(bit(Signal.SIGUSR1))
    expect(t.hint()).toBe(NO_THREAD_SIGNAL)
    expect(await t.claim()).toBe(0)
  })

  test("the lowest caught signal is claimed first and the hint follows the set", async () => {
    const f = await threadedProcess()
    const t = f.thread()
    await f.dispose(Signal.SIGUSR1, RuntimeSignalMode.HANDLE)
    await f.dispose(Signal.SIGUSR2, RuntimeSignalMode.HANDLE)
    await f.kill(f.main, 2, Signal.SIGUSR2)
    await f.kill(f.main, 2, Signal.SIGUSR1)
    expect(t.hint()).toBe(Signal.SIGUSR1)
    expect(await t.claim()).toBe(Signal.SIGUSR1)
    expect(t.hint()).toBe(Signal.SIGUSR2)
    expect(await t.claim()).toBe(Signal.SIGUSR2)
    expect(await t.claim()).toBe(0)
  })

  test("every send that leaves the signal caught and deliverable wakes the thread", async () => {
    const f = await threadedProcess()
    const t = f.thread()
    for (const signal of [Signal.SIGUSR1, Signal.SIGUSR2, Signal.SIGTSTP, Signal.SIGCONT])
      await f.dispose(signal, RuntimeSignalMode.HANDLE)
    const wakesOn = async (signal: number) => {
      const park = t.park()
      const noticed = f.notices().length
      expect(await f.kill(f.main, 2, signal)).toBe(0)
      expect(t.park()).toBeGreaterThan(park)
      expect(f.notices().slice(noticed)).toEqual([
        expect.objectContaining({ pids: [f.child.pid], fatalPids: [], signal }),
      ])
    }
    // The hint already names SIGUSR2; a lower signal replaces it.
    await wakesOn(Signal.SIGUSR2)
    await wakesOn(Signal.SIGUSR1)
    expect(t.hint()).toBe(Signal.SIGUSR1)
    // A higher one leaves the hint as it is, and still wakes the thread.
    expect(await t.claim()).toBe(Signal.SIGUSR1)
    await wakesOn(Signal.SIGTSTP)
    await wakesOn(Signal.SIGUSR2)
    expect(t.hint()).toBe(Signal.SIGUSR2)
    expect(await t.claim()).toBe(Signal.SIGUSR2)
    // A caught SIGCONT discards the caught SIGTSTP the hint named and takes its place.
    expect(t.hint()).toBe(Signal.SIGTSTP)
    await wakesOn(Signal.SIGCONT)
    expect(t.hint()).toBe(Signal.SIGCONT)
    expect(await t.claim()).toBe(Signal.SIGCONT)
    expect(await t.claim()).toBe(0)
  })

  test("a blocked signal stays pending, shows in sigpending and is delivered on unblock", async () => {
    const f = await threadedProcess()
    const t = f.thread()
    await f.dispose(Signal.SIGUSR1, RuntimeSignalMode.HANDLE)
    await f.dispose(Signal.SIGTERM, RuntimeSignalMode.HANDLE)
    expect((await t.mask(SignalMaskHow.BLOCK, bit(Signal.SIGUSR1, Signal.SIGTERM))).value).toBe(0n)
    expect(await f.kill(f.main, 2, Signal.SIGUSR1)).toBe(0)
    expect(t.hint()).toBe(NO_THREAD_SIGNAL)
    expect(await t.claim()).toBe(0)
    // sigpending is (the thread's set ∪ the process's) ∩ the thread's mask.
    await f.ask(f.main, encodeOwnerSignalMask(SignalMaskHow.BLOCK, bit(Signal.SIGTERM)))
    await f.ask(f.main, encodeOwnerKillPid(f.child.pid, Signal.SIGTERM))
    expect(f.processPending(Signal.SIGTERM)).toBe(true)
    expect(await t.pending()).toBe(bit(Signal.SIGUSR1, Signal.SIGTERM))
    expect((await t.mask(SignalMaskHow.UNBLOCK, bit(Signal.SIGUSR1))).value).toBe(
      bit(Signal.SIGUSR1, Signal.SIGTERM),
    )
    expect(t.hint()).toBe(Signal.SIGUSR1)
    expect(await t.pending()).toBe(bit(Signal.SIGTERM))
    expect(await t.claim()).toBe(Signal.SIGUSR1)
    // The main image blocks the process's SIGTERM, so the thread that unblocks it takes it.
    await t.mask(SignalMaskHow.SETMASK, 0n)
    expect(t.hint()).toBe(Signal.SIGTERM)
    expect(await t.claimSignal(Signal.SIGTERM)).toBe(1)
    expect(f.processPending(Signal.SIGTERM)).toBe(false)
    expect(t.hint()).toBe(NO_THREAD_SIGNAL)
  })

  test("SIG_IGN discards at send when unblocked, and flushes a blocked pending signal", async () => {
    const f = await threadedProcess()
    const t = f.thread()
    await f.dispose(Signal.SIGUSR1, RuntimeSignalMode.IGNORE)
    const noticed = f.notices().length
    expect(await f.kill(f.main, 2, Signal.SIGUSR1)).toBe(0)
    expect(t.hint()).toBe(NO_THREAD_SIGNAL)
    expect(f.notices().length).toBe(noticed)
    // A blocked signal is never ignored at send, but a later SIG_IGN removes it.
    await t.mask(SignalMaskHow.BLOCK, bit(Signal.SIGUSR1, Signal.SIGWINCH))
    expect(await f.kill(f.main, 2, Signal.SIGUSR1)).toBe(0)
    expect(await f.kill(f.main, 2, Signal.SIGWINCH)).toBe(0)
    expect(await t.pending()).toBe(bit(Signal.SIGUSR1, Signal.SIGWINCH))
    await f.dispose(Signal.SIGUSR1, RuntimeSignalMode.HANDLE)
    await f.dispose(Signal.SIGUSR1, RuntimeSignalMode.IGNORE)
    expect(await t.pending()).toBe(bit(Signal.SIGWINCH))
    // An ignore default (SIGWINCH) is discarded when the thread unblocks it.
    await t.mask(SignalMaskHow.SETMASK, 0n)
    expect(await t.pending()).toBe(0n)
    expect(t.hint()).toBe(NO_THREAD_SIGNAL)
    expect(readOutcome(f.row().signals.outcome)).toBeNull()
  })

  test("a default terminating signal ends the process whatever the main image's mask", async () => {
    const f = await threadedProcess()
    const t = f.thread()
    await f.ask(f.main, encodeOwnerSignalMask(SignalMaskHow.BLOCK, bit(Signal.SIGTERM)))
    expect(await f.kill(t.lane, 2, Signal.SIGTERM)).toBe(0)
    expect(readOutcome(f.row().signals.outcome)).toMatchObject({
      kind: ProcessExitKind.SIGNALED,
      code: Signal.SIGTERM,
    })
    expect(f.notices().at(-1)).toMatchObject({
      fatalPids: [f.child.pid],
      signal: Signal.SIGTERM,
    })
  })

  test("a blocked default terminating signal ends the process when the thread unblocks it", async () => {
    const f = await threadedProcess()
    const t = f.thread()
    await t.mask(SignalMaskHow.BLOCK, bit(Signal.SIGINT))
    expect(await f.kill(f.main, 2, Signal.SIGINT)).toBe(0)
    expect(readOutcome(f.row().signals.outcome)).toBeNull()
    expect((await t.mask(SignalMaskHow.UNBLOCK, bit(Signal.SIGINT))).result).toBe(0)
    expect(readOutcome(f.row().signals.outcome)).toMatchObject({ code: Signal.SIGINT })
  })

  test("a caught pending signal whose handler is reset to SIG_DFL acts on delivery", async () => {
    const f = await threadedProcess()
    const t = f.thread()
    await f.dispose(Signal.SIGHUP, RuntimeSignalMode.HANDLE)
    await f.kill(f.main, 2, Signal.SIGHUP)
    expect(t.hint()).toBe(Signal.SIGHUP)
    await f.dispose(Signal.SIGHUP, RuntimeSignalMode.DEFAULT)
    expect(t.hint()).toBe(NO_THREAD_SIGNAL)
    expect(readOutcome(f.row().signals.outcome)).toMatchObject({ code: Signal.SIGHUP })
  })

  test("a default stop sent to a thread stops the process and discards every SIGCONT", async () => {
    const f = await threadedProcess(2)
    const [a, b] = [f.thread(0), f.thread(1)]
    // A group of its own under the leader's session is not orphaned, so SIGTSTP stops it.
    expect(await f.ask(f.main, encodeOwnerSetpgid(f.child.pid, f.child.pid))).toBe(0)
    await f.dispose(Signal.SIGCONT, RuntimeSignalMode.HANDLE)
    await b.mask(SignalMaskHow.BLOCK, bit(Signal.SIGCONT))
    await f.ask(f.main, encodeOwnerSignalMask(SignalMaskHow.BLOCK, bit(Signal.SIGCONT)))
    await f.kill(f.main, 3, Signal.SIGCONT)
    await f.ask(f.main, encodeOwnerKillPid(f.child.pid, Signal.SIGCONT))
    expect(await b.pending()).toBe(bit(Signal.SIGCONT))
    expect(f.processPending(Signal.SIGCONT)).toBe(true)
    // Only the first thread leaves the process's SIGCONT unblocked: it is routed there.
    expect(a.hint()).toBe(Signal.SIGCONT)
    expect(await f.kill(f.main, 2, Signal.SIGTSTP)).toBe(0)
    expect(jobStopSignal(controlLoad(f.row().signals.jobStop!))).toBe(Signal.SIGTSTP)
    expect(await b.pending()).toBe(0n)
    expect(f.processPending(Signal.SIGCONT)).toBe(false)
    expect(a.hint()).toBe(NO_THREAD_SIGNAL)
  })

  test("SIGCONT to a thread of a stopped process resumes it and runs only that thread's handler", async () => {
    const f = await threadedProcess(2)
    const [a, b] = [f.thread(0), f.thread(1)]
    await f.dispose(Signal.SIGCONT, RuntimeSignalMode.HANDLE)
    await f.dispose(Signal.SIGTSTP, RuntimeSignalMode.DEFAULT)
    expect(await f.ask(f.main, encodeOwnerKillPid(f.child.pid, Signal.SIGSTOP))).toBe(0)
    expect(jobStopSignal(controlLoad(f.row().signals.jobStop!))).toBe(Signal.SIGSTOP)
    // A stop signal pending on another thread is discarded by the continue.
    await b.mask(SignalMaskHow.BLOCK, bit(Signal.SIGTSTP))
    await f.kill(f.main, 3, Signal.SIGTSTP)
    expect(await b.pending()).toBe(bit(Signal.SIGTSTP))
    expect(await f.kill(f.main, 2, Signal.SIGCONT)).toBe(0)
    expect(controlLoad(f.row().signals.jobStop!)).toBe(0)
    expect(await b.pending()).toBe(0n)
    expect(f.processPending(Signal.SIGCONT)).toBe(false)
    expect(a.hint()).toBe(Signal.SIGCONT)
    expect(b.hint()).toBe(NO_THREAD_SIGNAL)
    expect(await a.claim()).toBe(Signal.SIGCONT)
    expect(await a.claim()).toBe(0)
    expect(await b.claim()).toBe(0)
  })

  test("SIGCONT resumes the process even when the thread blocks or ignores it", async () => {
    const f = await threadedProcess()
    const t = f.thread()
    await f.ask(f.main, encodeOwnerKillPid(f.child.pid, Signal.SIGSTOP))
    expect(await f.kill(f.main, 2, Signal.SIGCONT)).toBe(0)
    expect(controlLoad(f.row().signals.jobStop!)).toBe(0)
    // SIGCONT's default ignores it: nothing stays on the thread.
    expect(await t.pending()).toBe(0n)
    await t.mask(SignalMaskHow.BLOCK, bit(Signal.SIGCONT))
    await f.ask(f.main, encodeOwnerKillPid(f.child.pid, Signal.SIGSTOP))
    expect(await f.kill(f.main, 2, Signal.SIGCONT)).toBe(0)
    expect(controlLoad(f.row().signals.jobStop!)).toBe(0)
    expect(await t.pending()).toBe(bit(Signal.SIGCONT))
    expect(t.hint()).toBe(NO_THREAD_SIGNAL)
  })

  test("SIGKILL and SIGSTOP sent to a thread act on the whole process", async () => {
    const f = await threadedProcess()
    expect(await f.kill(f.main, 2, Signal.SIGSTOP)).toBe(0)
    expect(jobStopSignal(controlLoad(f.row().signals.jobStop!))).toBe(Signal.SIGSTOP)
    expect(await f.kill(f.main, 2, Signal.SIGKILL)).toBe(0)
    expect(readOutcome(f.row().signals.outcome)).toMatchObject({ code: Signal.SIGKILL })
  })

  test("to the main image it is process delivery to the caller's own row, sent as SI_TKILL", async () => {
    const f = await threadedProcess()
    const t = f.thread()
    await f.dispose(Signal.SIGUSR1, RuntimeSignalMode.HANDLE)
    await f.dispose(Signal.SIGUSR2, RuntimeSignalMode.HANDLE)
    expect(await f.kill(t.lane, MAIN_THREAD_ID, Signal.SIGUSR1)).toBe(0)
    expect(f.processPending(Signal.SIGUSR1)).toBe(true)
    expect(t.hint()).toBe(NO_THREAD_SIGNAL)
    const queued = (signal: number) =>
      (controlLoad(f.row().signals.signalState, signal) & SIGNAL_QUEUED_PENDING) !== 0
    expect(queued(Signal.SIGUSR1)).toBe(true)
    const id = f.main.publish(encodeOwnerClaimQueuedSignal(Signal.SIGUSR1))
    expect(await laneResult(f.main, id)).toBe(1)
    expect(decodeClaimQueuedSignalReply(f.main.reply(id))).toEqual({
      code: SiCode.SI_TKILL,
      pid: f.row().processIdentity.pid,
      uid: expect.any(Number),
      value: 0,
    })
    // A signal already pending keeps its first siginfo: kill's SI_USER stays.
    expect(await f.ask(f.main, encodeOwnerKillPid(f.child.pid, Signal.SIGUSR2))).toBe(0)
    expect(await f.kill(t.lane, MAIN_THREAD_ID, Signal.SIGUSR2)).toBe(0)
    expect(f.processPending(Signal.SIGUSR2)).toBe(true)
    expect(queued(Signal.SIGUSR2)).toBe(false)
  })

  test("results: probes, missing threads, invalid signals and an exiting process", async () => {
    const f = await threadedProcess()
    const t = f.thread()
    for (const lane of [f.main, t.lane]) {
      expect(await f.kill(lane, 2, 0)).toBe(0)
      expect(await f.kill(lane, MAIN_THREAD_ID, 0)).toBe(0)
      expect(await f.kill(lane, 3, 0)).toBe(-ESRCH)
      expect(await f.kill(lane, 3, Signal.SIGUSR1)).toBe(-ESRCH)
      for (const selector of [0, -1, THREAD_ID_LIMIT])
        expect(await f.kill(lane, selector, 0)).toBe(-EINVAL)
      for (const signal of [-1, 32, 33, 65]) expect(await f.kill(lane, 2, signal)).toBe(-EINVAL)
    }
    // SIGRTMIN (34) is a valid signal.
    await f.dispose(34, RuntimeSignalMode.HANDLE)
    expect(await f.kill(f.main, 2, 34)).toBe(0)
    expect(t.hint()).toBe(34)
    // A retired thread is gone, and its set retires with it.
    f.service.handle({ type: OwnerControlType.RETIRE_IMAGE, key: t.key })
    expect(await f.kill(f.main, 2, Signal.SIGUSR1)).toBe(-ESRCH)
    // An exit the process selected takes nothing.
    const g = await threadedProcess()
    expect(selectArbiterExit(g.row().signals.arbiter, 8).own).toBe(true)
    expect(await g.kill(g.main, 2, Signal.SIGTERM)).toBe(0)
    expect(await g.kill(g.main, 2, 0)).toBe(0)
    expect(readOutcome(g.row().signals.outcome)).toBeNull()
    expect(g.thread().hint()).toBe(NO_THREAD_SIGNAL)
  })

  test("a thread claims only a signal routed to it, and waits through its own request", async () => {
    const f = await threadedProcess()
    const t = f.thread()
    expect(await f.dispose(Signal.SIGUSR1, RuntimeSignalMode.HANDLE)).toBe(0)
    expect(await f.dispose(Signal.SIGUSR2, RuntimeSignalMode.HANDLE)).toBe(0)
    // A process signal the main image leaves unblocked is the main image's to claim.
    expect(await f.ask(f.main, encodeOwnerKillPid(f.child.pid, Signal.SIGUSR2))).toBe(0)
    expect(await t.claimSignal(Signal.SIGUSR2)).toBe(0)
    // A stale hint claims nothing; the hint names what is left.
    expect(await f.kill(f.main, 2, Signal.SIGUSR1)).toBe(0)
    expect(await t.claimSignal(Signal.SIGUSR2)).toBe(0)
    expect(t.hint()).toBe(Signal.SIGUSR1)
    expect(await t.claimSignal(Signal.SIGUSR1, true)).toBe(-EINVAL)
    expect(await t.claim()).toBe(Signal.SIGUSR1)
    expect(t.hint()).toBe(NO_THREAD_SIGNAL)
    expect(f.processPending(Signal.SIGUSR2)).toBe(true)
  })
})

describe("a thread's exit announcement", () => {
  test("a caught signal queued just before thread_exit is never delivered after it", async () => {
    const f = await threadedProcess()
    const t = f.thread()
    await f.dispose(Signal.SIGUSR1, RuntimeSignalMode.HANDLE)
    expect(await f.kill(f.main, 2, Signal.SIGUSR1)).toBe(0)
    expect(t.hint()).toBe(Signal.SIGUSR1)
    expect(await f.ask(t.lane, encodeOwnerThreadExit())).toBe(0)
    // The hint names nothing, and a claim of the old hint finds no live thread.
    expect(t.hint()).toBe(NO_THREAD_SIGNAL)
    expect(await t.claimSignal(Signal.SIGUSR1)).toBe(-ESRCH)
    expect(await f.ask(t.lane, encodeOwnerThreadSignalPending())).toBe(-ESRCH)
    // A later SIG_IGN, and a handler installed again, sweep nothing back onto the thread.
    await f.dispose(Signal.SIGUSR1, RuntimeSignalMode.IGNORE)
    await f.dispose(Signal.SIGUSR1, RuntimeSignalMode.HANDLE)
    expect(t.hint()).toBe(NO_THREAD_SIGNAL)
    expect(await t.claimSignal(Signal.SIGUSR1)).toBe(-ESRCH)
    expect(await f.kill(f.main, 2, Signal.SIGUSR1)).toBe(-ESRCH)
    expect(t.hint()).toBe(NO_THREAD_SIGNAL)
  })

  test("a blocked fatal signal queued before thread_exit cannot end the process after it", async () => {
    const f = await threadedProcess()
    const t = f.thread()
    await t.mask(SignalMaskHow.BLOCK, bit(Signal.SIGTERM))
    expect(await f.kill(f.main, 2, Signal.SIGTERM)).toBe(0)
    expect(await t.pending()).toBe(bit(Signal.SIGTERM))
    expect(await f.ask(t.lane, encodeOwnerThreadExit())).toBe(0)
    await f.dispose(Signal.SIGTERM, RuntimeSignalMode.IGNORE)
    expect(
      await f.ask(t.lane, encodeOwnerSignalMask(SignalMaskHow.UNBLOCK, bit(Signal.SIGTERM))),
    ).toBe(-ESRCH)
    await f.dispose(Signal.SIGTERM, RuntimeSignalMode.DEFAULT)
    expect(await f.ask(t.lane, encodeOwnerSignalMask(SignalMaskHow.SETMASK, 0n))).toBe(-ESRCH)
    expect(readOutcome(f.row().signals.outcome)).toBeNull()
  })

  test("only a live secondary announces, once, and an announced thread starts no thread", async () => {
    const f = await threadedProcess(2)
    const t = f.thread()
    expect(await f.ask(f.main, encodeOwnerThreadExit())).toBe(-ESRCH)
    expect(await f.ask(t.lane, encodeOwnerThreadExit())).toBe(0)
    expect(await f.ask(t.lane, encodeOwnerThreadExit())).toBe(-ESRCH)
    expect(await f.ask(t.lane, encodeOwnerThreadSpawn(0, false))).toBe(-ESRCH)
    // Its sibling keeps its signal life.
    await f.dispose(Signal.SIGUSR1, RuntimeSignalMode.HANDLE)
    expect(await f.kill(f.main, 3, Signal.SIGUSR1)).toBe(0)
    expect(f.thread(1).hint()).toBe(Signal.SIGUSR1)
  })
})

describe("the runtime_proc.thread_kill import", () => {
  const unused = (): never => {
    throw new Error("unexpected service operation")
  }
  const processABI = (threadKill?: ProcessService["threadKill"]) =>
    new ProcessABI({
      processIdentity: { pid: 7, parentPid: 0 },
      memory: new WebAssembly.Memory({ initial: 1 }),
      descriptors: new DescriptorTable(),
      fs: new TestVfs(),
      pid: 7,
      signals: {
        signalState: createSignalState(),
        interrupt: new Int32Array(new SharedArrayBuffer(4)),
        requestedSignal: new Int32Array(new SharedArrayBuffer(4)),
        outcome: outcomeWord(),
      },
      service: {
        cwd: unused,
        startStatus: unused,
        waitJob: unused,
        jobEmpty: unused,
        jobCleanupReady: unused,
        wait: unused,
        waitid: unused,
        childExited: unused,
        kill: unused,
        killJob: unused,
        jobOf: unused,
        defaultSignal: unused,
        ...(threadKill ? { threadKill } : {}),
      },
    })

  test("forwards the selector and signal, and is ENOSYS without a process owner", () => {
    const sent: [number, number][] = []
    const abi = processABI((selector, signal) => {
      sent.push([selector, signal])
      return selector === 2 ? 0 : -ESRCH
    })
    const kill = abi.imports.thread_kill!
    expect([kill(2, Signal.SIGUSR1), kill(5, 0)]).toEqual([0, -ESRCH])
    expect(sent).toEqual([
      [2, Signal.SIGUSR1],
      [5, 0],
    ])
    abi.enterChildMode({ childPid: 77, parentLogicalPid: 7, exec: unused })
    expect(kill(2, Signal.SIGUSR1)).toBe(-ENOSYS)
    expect(sent.length).toBe(2)
    expect(processABI().imports.thread_kill!(2, Signal.SIGUSR1)).toBe(-ENOSYS)
  })

  test("a secondary's probe reads only its own hint word", () => {
    const lane = new SharedArrayBuffer(PARK_LANE_BYTES)
    const hint = parkLaneThreadSignal(lane)
    const signals = { threadSignal: hint } as unknown as SignalTransport
    expect(threadSignalPending(signals)).toBe(false)
    Atomics.store(hint, 0, Signal.SIGUSR1)
    expect(threadSignalPending(signals)).toBe(true)
  })
})
