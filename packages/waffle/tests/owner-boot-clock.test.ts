import { afterEach, beforeEach, expect, test } from "bun:test"
import { startWorkerCpuClock } from "../browser/worker/cpu-clock.js"
import {
  bootClockError,
  bootEpochNs,
  installBootEpoch,
  sinceBootNs,
  type BootClock,
} from "../core/control/boot-clock.js"
import { startMarkMicros } from "../core/control/clock-ticks.js"
import { PARK_LANE_BYTES } from "../core/control/park-lane.js"
import { directoryState } from "../proc/directory.js"
import { directoryRow, PROCESS_CPU_MAIN } from "../proc/directory/admission.js"
import { CpuSlotWord } from "../proc/directory/cpu-slots.js"
import { processCpuTime } from "../proc/directory/cpu-time.js"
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
import { HeldCharges, imageCharge } from "../proc/owner/procfs.js"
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
  installBootEpoch(booted)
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
  expect(mark()).toBeGreaterThan(kernelMark() + slack)
  await finishComparison(owner, owner.lane.publish(CREATE))
  expect(mark()).toBeLessThanOrEqual(kernelMark() + slack)
  expect(mark()).toBeGreaterThan(kernelMark() - slack)
})

test("losing the kernel during the comparison answers a waiting timer request", async () => {
  const { kernel, lane, pages, service } = await comparingOwner()
  const created = lane.publish(CREATE)
  await settle()
  expect(lane.result(created)).toBeUndefined()
  wakeVfsLaneLost({ sab: kernel.sab })
  service.handle({ type: OwnerControlType.VFS_OWNER_LOST })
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

/**
 * A child whose main thread and second thread run on the kernel's clock and are killed while their
 * owner, `aheadNs` ahead of the kernel, still compares its own.
 */
async function killedWhileComparing(aheadNs: bigint) {
  installBootEpoch(booted - aheadNs)
  const owner = await ownerWithThreads(cleanup)
  const connection = connectKernel(owner.service, aheadNs)
  await holdSecondAnswer(connection)
  const { child } = owner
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
  await Bun.sleep(RAN_MS)
  return {
    ...owner,
    ...connection,
    lane: owner.leaderLane,
    used: () => processCpuTime(child.directory, child.slot, child.pid) ?? NaN,
    /** Kill the child and `stop` its images; returns what both threads can have used, in us. */
    kill(stop: () => void) {
      terminateSignal(directoryState(child).signals, Signal.SIGKILL)
      const least = now() - latest
      stop()
      const most = now() - earliest
      return { least: least * lanes.length * 1_000, most: most * lanes.length * 1_000 }
    },
  }
}

const RAN_MS = 20
/** How long the comparison goes on after the kill: time that must not be charged. */
const HELD_MS = 100
const SKEWS_NS = [["ahead of", AHEAD_NS] as const, ["behind", -AHEAD_NS] as const]

/** Both threads' stretches end on the owner's clock, which is as close as it knows. */
function expectUsed(used: number, { least, most }: { least: number; most: number }): void {
  const slack = (2 * Number(bootClockError()!)) / Number(NS_PER_MICRO)
  expect(used).toBeGreaterThanOrEqual(Math.floor(least - slack))
  expect(used).toBeLessThanOrEqual(Math.ceil(most + slack))
}

test.each(SKEWS_NS)(
  "images killed while their owner, %s the kernel, compares its clock are charged up to the kill",
  async (_, aheadNs) => {
    const owner = await killedWhileComparing(aheadNs)
    const { service } = owner
    const ran = owner.kill(() => {
      for (const key of [THREAD_IMAGE, MAIN_IMAGE])
        service.handle({ type: OwnerControlType.RETIRE_IMAGE, key })
    })
    await Bun.sleep(HELD_MS)
    await finishComparison(owner, owner.lane.publish(CREATE))
    expectUsed(owner.used(), ran)
  },
)

test.each(SKEWS_NS)(
  "a process killed while its owner, %s the kernel, compares its clock is confirmed with its usage",
  async (_, aheadNs) => {
    const owner = await killedWhileComparing(aheadNs)
    const { child, service, pages } = owner
    const confirmed = () => pages.some((page) => page.type === OwnerPageType.PROCESS_CONFIRMED)
    const ran = owner.kill(() =>
      service.handle({
        type: OwnerControlType.CONFIRM_PROCESS,
        id: 1,
        root: ROOT_KEY,
        slot: child.slot,
        pid: child.pid,
      }),
    )
    await Bun.sleep(HELD_MS)
    expect(confirmed()).toBe(false)
    await eventually(() => {
      if (owner.kernel.asked()) owner.kernel.answer(owner.kernelNow())
      return confirmed()
    }, true)
    expectUsed(owner.used(), ran)
  },
)

test("an exec that replaces a running image during the comparison charges its last stretch", () => {
  const { leader } = mountOwnerRoot({ key: ROOT, contextKey: CALLER.contextKey }, cleanup)
  const AHEAD_MS = 1_000
  let kernelMs = 5_000
  const boot = clockAt(() => kernelMs + AHEAD_MS)
  const held = new HeldCharges()
  held.begin()
  imageCharge(leader, boot, undefined, held)
  const now = () => kernelMs
  const lane = new SharedArrayBuffer(PARK_LANE_BYTES)
  const guest = clockAt(now)
  const clock = startWorkerCpuClock({
    lane,
    laneId: 0,
    process: leader,
    secondary: false,
    now,
    boot: guest,
  })
  cleanup.push(() => clock.stop())
  kernelMs += RAN_MS
  imageCharge(leader, boot, undefined, held)
  kernelMs += HELD_MS
  expect(held.pending).toBe(true)
  held.settle(BigInt(-AHEAD_MS) * NS_PER_MICRO * 1_000n)
  expect(processCpuTime(leader.directory, leader.slot, leader.pid)).toBe(RAN_MS * 1_000)
})
