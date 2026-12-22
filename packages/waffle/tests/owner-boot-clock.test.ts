import { afterEach, beforeEach, expect, test } from "bun:test"
import { startWorkerCpuClock } from "../browser/worker/cpu-clock.js"
import {
  bootEpochNs,
  installBootEpoch,
  sinceBootNs,
  type BootClock,
} from "../core/control/boot-clock.js"
import { startMarkMicros, wholeMicrosBigInt } from "../core/control/clock-ticks.js"
import { PARK_LANE_BYTES } from "../core/control/park-lane.js"
import { directoryState } from "../proc/directory.js"
import { directoryRow, PROCESS_CPU_MAIN } from "../proc/directory/admission.js"
import { CpuSlotWord } from "../proc/directory/cpu-slots.js"
import { addSlotCpu, processCpuTime, readGroupCpuMicros } from "../proc/directory/cpu-time.js"
import type { OwnerRequestLane } from "../proc/owner/lane.js"
import { OwnerControlType, OwnerPageType } from "../proc/owner/message-types.js"
import {
  decodeItimerspecReply,
  encodeOwnerTimerCreate,
  encodeOwnerTimerGettime,
  encodeOwnerTimerSettime,
  TIMER_ABSTIME,
  TimerClock,
  TimerNotify,
} from "../proc/owner/timer-codec.js"
import { imageCharge } from "../proc/owner/procfs.js"
import type { ProcessOwnerService } from "../proc/owner/service.js"
import { terminateSignal } from "../proc/signals.js"
import { ProcessErrno, Signal } from "../proc/types.js"
import { wakeVfsLaneLost } from "../vfs/runtime-bridge.js"
import {
  AuthorityOpcode,
  LANE_TOTAL_BYTES,
  LaneState,
  WORD_ERRNO,
  WORD_FRAME_LEN,
  WORD_OPCODE,
  WORD_OWNER_EPOCH,
  WORD_REPLY_INCARNATION,
  WORD_REQUEST_INCARNATION,
  WORD_RES_HI,
  WORD_RES_LO,
  WORD_STATE,
  WORD_WAIT_SEQ,
} from "../vfs/transport/lane-layout.js"
import { mountOwnerRoot } from "./fixtures/owner-root.js"
import {
  laneResult,
  MAIN_IMAGE,
  ownerWithThreads,
  ROOT_KEY,
  THREAD_IMAGE,
} from "./fixtures/owner-thread.js"
import { eventually } from "./fixtures/relay-lanes.js"
import { restoreBootEpoch } from "./fixtures/restore-boot-epoch.js"
import { reserveOwnerChild } from "./owner-harness.js"

const ROOT = 1
const IMAGE = 2
const CALLER = { contextKey: 1, uid: 0, gid: 0, umask: 0o022 }
const EPOCH = 1
const NS_PER_SEC = 1_000_000_000n
const NS_PER_MICRO = 1_000n
/** The owner's clock is this far ahead of the kernel's until it is corrected. */
const AHEAD_NS = 3_600n * NS_PER_SEC
const TIMER_NS = 300n * NS_PER_SEC
/** Longer than any step below takes: a deadline that is off by the skew is off by far more. */
const PATIENCE_NS = 60n * NS_PER_SEC

const cleanup: (() => void)[] = []
let booted = 0n
beforeEach(() => {
  booted = bootEpochNs()
})
afterEach(() => {
  for (const stop of cleanup.splice(0).toReversed()) stop()
  restoreBootEpoch(booted)
})

/** A kernel lane the test answers by hand. */
function handServedLane() {
  const sab = new SharedArrayBuffer(LANE_TOTAL_BYTES)
  const words = new Int32Array(sab)
  Atomics.store(words, WORD_OWNER_EPOCH, EPOCH)
  return {
    sab,
    asked: () => Atomics.load(words, WORD_STATE) === LaneState.REQUEST_READY,
    /** Answer the clock question that is waiting. */
    answer(ns: bigint): void {
      expect(Atomics.load(words, WORD_OPCODE)).toBe(AuthorityOpcode.READ_BOOT_CLOCK)
      Atomics.store(words, WORD_ERRNO, 0)
      Atomics.store(words, WORD_FRAME_LEN, 0)
      Atomics.store(words, WORD_RES_LO, Number(BigInt.asIntN(32, ns)))
      Atomics.store(words, WORD_RES_HI, Number(ns >> 32n))
      Atomics.store(words, WORD_REPLY_INCARNATION, Atomics.load(words, WORD_REQUEST_INCARNATION))
      Atomics.store(words, WORD_STATE, LaneState.DONE)
      Atomics.add(words, WORD_WAIT_SEQ, 1)
      Atomics.notify(words, WORD_WAIT_SEQ)
    },
  }
}

/** The kernel lane of an owner whose clock is `aheadNs` ahead of the kernel's. */
function connectKernel(service: ProcessOwnerService, aheadNs: bigint) {
  const kernelBase = sinceBootNs() - aheadNs - process.hrtime.bigint()
  const kernel = handServedLane()
  service.handle({ type: OwnerControlType.KERNEL, lane: kernel.sab, epoch: EPOCH })
  return { kernel, kernelNow: () => process.hrtime.bigint() + kernelBase }
}

type Connection = ReturnType<typeof connectKernel>

/** Answer the first question so late that a second round is needed, and hold that one. */
async function holdSecondAnswer({ kernel, kernelNow }: Connection): Promise<void> {
  await eventually(kernel.asked, true)
  await Bun.sleep(2)
  kernel.answer(kernelNow())
  await eventually(kernel.asked, true)
}

/**
 * An owner an hour ahead of its kernel, with one guest image registered as the page does it: right
 * after the kernel lane. It waits for the answer to its second question.
 */
async function comparingOwner() {
  const owner = mountOwnerRoot({ key: ROOT, contextKey: CALLER.contextKey }, cleanup)
  installBootEpoch(booted - AHEAD_NS)
  const connection = connectKernel(owner.service, AHEAD_NS)
  const lane = owner.register(IMAGE, owner.leader, CALLER, new SharedArrayBuffer(PARK_LANE_BYTES))
  await holdSecondAnswer(connection)
  return { ...owner, ...connection, lane }
}

function settle(turns = 20): Promise<void> {
  return Array.from({ length: turns }).reduce<Promise<void>>(
    (previous) => previous.then(() => new Promise((resolve) => setTimeout(resolve))),
    Promise.resolve(),
  )
}

const CREATE = encodeOwnerTimerCreate(TimerClock.MONOTONIC, TimerNotify.NONE, Signal.SIGALRM, 0, 0)

/** Answer clock questions until the owner stops asking and `lane` has its result. */
async function finishComparison(
  owner: Connection & { readonly lane: OwnerRequestLane },
  id: number,
): Promise<number | undefined> {
  await eventually(() => {
    if (owner.kernel.asked()) owner.kernel.answer(owner.kernelNow())
    return owner.lane.result(id) !== undefined
  }, true)
  return owner.lane.result(id)
}

test("a timer armed while the owner still compares its clock waits, and keeps its deadline", async () => {
  const owner = await comparingOwner()
  const { kernelNow, lane } = owner
  const created = lane.publish(CREATE)
  await settle()
  expect(lane.result(created)).toBeUndefined()

  const timer = await finishComparison(owner, created)
  expect(timer).toBeGreaterThanOrEqual(0)
  const deadline = kernelNow() + TIMER_NS
  const armed = lane.publish(
    encodeOwnerTimerSettime(timer!, TIMER_ABSTIME, {
      intervalSec: 0n,
      intervalNsec: 0,
      valueSec: deadline / NS_PER_SEC,
      valueNsec: Number(deadline % NS_PER_SEC),
    }),
  )
  expect(await laneResult(lane, armed)).toBe(0)
  const read = lane.publish(encodeOwnerTimerGettime(timer!))
  expect(await laneResult(lane, read)).toBe(0)
  const { valueSec, valueNsec } = decodeItimerspecReply(lane.reply(read))
  const left = valueSec * NS_PER_SEC + BigInt(valueNsec)
  expect(left).toBeLessThanOrEqual(TIMER_NS + NS_PER_SEC)
  expect(left).toBeGreaterThan(TIMER_NS - PATIENCE_NS)
})

test("an image registered before the owner's clock is corrected keeps a true registration mark", async () => {
  const owner = await comparingOwner()
  const words = directoryRow(owner.leader.directory, owner.leader.slot)
  const mark = () => Atomics.load(words, PROCESS_CPU_MAIN + CpuSlotWord.REGISTERED)
  const kernelMark = () => startMarkMicros(Number(owner.kernelNow() / NS_PER_MICRO) / 1_000)
  const slack = PATIENCE_NS / NS_PER_MICRO
  await finishComparison(owner, owner.lane.publish(CREATE))
  expect(mark()).toBeLessThanOrEqual(kernelMark() + slack)
  expect(mark()).toBeGreaterThan(kernelMark() - slack)
})

/** The kernel goes away while a clock question waits for its answer. */
function loseKernel({ kernel, service }: Connection & { readonly service: ProcessOwnerService }) {
  wakeVfsLaneLost({ sab: kernel.sab })
  service.handle({ type: OwnerControlType.VFS_OWNER_LOST })
}

test("losing the kernel during the comparison answers a waiting timer request", async () => {
  const owner = await comparingOwner()
  const { lane, pages } = owner
  const created = lane.publish(CREATE)
  await settle()
  expect(lane.result(created)).toBeUndefined()
  loseKernel(owner)
  expect(await laneResult(lane, created)).toBeGreaterThanOrEqual(0)
  expect(pages.filter((message) => message.type === OwnerPageType.FAULT)).toEqual([])
})

test("a root released during the comparison refuses its waiting timer request", async () => {
  const owner = await comparingOwner()
  const created = owner.lane.publish(CREATE)
  await settle()
  owner.service.handle({ type: OwnerControlType.RETIRE_IMAGE, key: IMAGE })
  owner.service.handle({ type: OwnerControlType.RELEASE_ROOT, key: ROOT })
  expect(await finishComparison(owner, created)).toBe(-ProcessErrno.SRCH)
})

/** A boot clock that reads `sinceBoot`, in milliseconds. */
function clockAt(sinceBoot: () => number): BootClock {
  return { bootEpochMs: 0, sinceBoot }
}

const RAN_MS = 20
/** An owner that takes an answer this late for a fresh one is this far behind the kernel. */
const LATE_MS = 80
/** How long the comparison goes on after the kill: time that must not be charged. */
const HELD_MS = 100
const SKEWS_NS = [["ahead of", AHEAD_NS] as const, ["behind", -AHEAD_NS] as const]

/** Answer the first question with the time it was asked at, and hold the second. */
async function holdAfterLateAnswer({ kernel, kernelNow }: Connection): Promise<void> {
  await eventually(kernel.asked, true)
  const asked = kernelNow()
  await Bun.sleep(LATE_MS)
  kernel.answer(asked)
  await eventually(kernel.asked, true)
}

/**
 * A child whose main thread and second thread run on the kernel's clock while their owner,
 * `aheadNs` ahead of the kernel, waits for an answer. `hold` serves the earlier ones.
 */
async function runningWhileComparing(aheadNs: bigint, hold = holdSecondAnswer) {
  installBootEpoch(booted - aheadNs)
  const owner = await ownerWithThreads(cleanup)
  const asking = performance.now()
  const connection = connectKernel(owner.service, aheadNs)
  await hold(connection)
  /** One answer places the owner's clock to within the time it took, and coarse readings. */
  const answerMs = performance.now() - asking + 0.1
  const { child, service } = owner
  const now = () => Number(connection.kernelNow() / NS_PER_MICRO) / 1_000
  const lanes = [owner.mainPark, owner.secondaries[0]!.parkLane]
  const earliest = now()
  for (const [index, lane] of lanes.entries()) {
    const boot = clockAt(now)
    const secondary = index > 0
    const clock = startWorkerCpuClock({ lane, laneId: 0, process: child, secondary, now, boot })
    cleanup.push(() => clock.stop())
  }
  const latest = now()
  // Longer than the answer took, so its error cannot hide a stretch that was not charged.
  await Bun.sleep(RAN_MS + answerMs)
  const used = () => processCpuTime(child.directory, child.slot, child.pid) ?? NaN
  return {
    ...owner,
    ...connection,
    lane: owner.leaderLane,
    now,
    used,
    confirm(id: number, { slot, pid }: { readonly slot: number; readonly pid: number }) {
      service.handle({ type: OwnerControlType.CONFIRM_PROCESS, id, root: ROOT_KEY, slot, pid })
    },
    /** `stop` both threads' images. Their usage must match what they ran. */
    expectCharged(stop: () => void): void {
      const least = (now() - latest - answerMs) * lanes.length
      stop()
      const most = (now() - earliest + answerMs) * lanes.length
      expect(used()).toBeGreaterThanOrEqual(Math.floor(least * 1_000))
      expect(used()).toBeLessThanOrEqual(Math.ceil(most * 1_000))
    },
  }
}

type RunningOwner = Awaited<ReturnType<typeof runningWhileComparing>>

function retire({ child, service }: RunningOwner): void {
  terminateSignal(directoryState(child).signals, Signal.SIGKILL)
  for (const key of [THREAD_IMAGE, MAIN_IMAGE])
    service.handle({ type: OwnerControlType.RETIRE_IMAGE, key })
}

test.each(SKEWS_NS)(
  "images killed while their owner, %s the kernel, compares its clock are charged up to the kill",
  async (_, aheadNs) => {
    const owner = await runningWhileComparing(aheadNs)
    owner.expectCharged(() => retire(owner))
    const used = owner.used()
    await Bun.sleep(HELD_MS)
    await finishComparison(owner, owner.lane.publish(CREATE))
    expect(owner.used()).toBe(used)
  },
)

test.each(SKEWS_NS)(
  "an owner %s the kernel that loses it keeps what the first answer showed",
  async (_, aheadNs) => {
    const owner = await runningWhileComparing(aheadNs)
    loseKernel(owner)
    expect(await laneResult(owner.lane, owner.lane.publish(CREATE))).toBeGreaterThanOrEqual(0)
    owner.expectCharged(() => retire(owner))
  },
)

test.each(SKEWS_NS)(
  "exits are confirmed with their usage while the owner, %s the kernel, waits for an answer",
  async (_, aheadNs) => {
    const owner = await runningWhileComparing(aheadNs)
    const { child, leader, pages } = owner
    const other = reserveOwnerChild(leader)
    const confirmed = () =>
      pages.flatMap((page) => (page.type === OwnerPageType.PROCESS_CONFIRMED ? [page.id] : []))
    owner.expectCharged(() => {
      terminateSignal(directoryState(child).signals, Signal.SIGKILL)
      owner.confirm(1, child)
    })
    terminateSignal(directoryState(other).signals, Signal.SIGKILL)
    owner.confirm(2, other)
    expect(confirmed()).toEqual([1, 2])
    expect(owner.kernel.asked()).toBe(true)
  },
)

test.each(SKEWS_NS)(
  "an exec that replaces a running image while the owner is %s the kernel charges its last stretch",
  async (_, aheadNs) => {
    const owner = await runningWhileComparing(aheadNs)
    owner.expectCharged(() => {
      owner.service.handle({ type: OwnerControlType.RETIRE_IMAGE, key: THREAD_IMAGE })
      imageCharge(owner.child)
    })
  },
)

const HOLDS = [
  ["no answer", ({ kernel }: Connection) => eventually(kernel.asked, true)] as const,
  ["one late answer", holdAfterLateAnswer] as const,
]
const UNSURE = SKEWS_NS.flatMap(([where, aheadNs]) =>
  HOLDS.map(([answers, hold]) => [where, answers, aheadNs, hold] as const),
)

test.each(UNSURE)(
  "CPU time /proc has shown stays when the owner, %s the kernel with %s, ends the images",
  async (_where, _answers, aheadNs, hold) => {
    const owner = await runningWhileComparing(aheadNs, hold)
    const { directory, slot, pid } = owner.child
    const shown = () => {
      const now = wholeMicrosBigInt(owner.now())
      const machine = [0]
      addSlotCpu(directory, machine, 1, now)
      return [readGroupCpuMicros(directory, slot, pid, [{ slot, pid }], now, 0n), machine[0]!]
    }
    const [before, machineBefore] = shown()
    if (aheadNs < 0n) expect(before).toBeGreaterThan(RAN_MS * 1_000)
    retire(owner)
    const [after, machineAfter] = shown()
    expect(after).toBeGreaterThanOrEqual(before!)
    expect(machineAfter).toBeGreaterThanOrEqual(machineBefore!)
    expect(owner.used()).toBe(after!)
  },
)

/** One image whose guest reads `guestMs` and whose owner is `aheadMs` ahead; all times scripted. */
function scriptedImage(aheadMs: number) {
  const { leader } = mountOwnerRoot({ key: ROOT, contextKey: CALLER.contextKey }, cleanup)
  let guestMs = 5_000
  const now = () => guestMs
  const charge = imageCharge(
    leader,
    clockAt(() => guestMs + aheadMs),
  )
  return {
    pass(ms: number): void {
      guestMs += ms
    },
    run() {
      const lane = new SharedArrayBuffer(PARK_LANE_BYTES)
      const boot = clockAt(now)
      const options = { lane, laneId: 0, process: leader, secondary: false, now, boot }
      const clock = startWorkerCpuClock(options)
      cleanup.push(() => clock.stop())
      return clock
    },
    /** Stop the image; returns its milliseconds of CPU time. */
    stop(): number {
      charge()
      return processCpuTime(leader.directory, leader.slot, leader.pid)! / 1_000
    },
  }
}

test.each([
  ["as the kernel's", 0, 46],
  ["ahead by more than the image waited", 131, 146],
  ["behind by less than the last stretch", -10, 36],
  ["behind by more than the last stretch", -50, 20],
])(
  "an owner's clock %s never charges more than the time since registration, or less than settled",
  (_, aheadMs, charged) => {
    const image = scriptedImage(aheadMs)
    image.pass(100)
    const clock = image.run()
    image.pass(20)
    clock.settle()
    image.pass(26)
    expect(image.stop()).toBe(charged)
  },
)
