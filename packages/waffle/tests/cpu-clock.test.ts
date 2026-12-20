import { afterEach, expect, test } from "bun:test"
import { startWorkerCpuClock, type WorkerCpuClock } from "../browser/worker/cpu-clock.js"
import { createJobStopController } from "../browser/worker/job-stop.js"
import {
  microsSinceMark,
  NOT_RUNNING_MICROS,
  startMarkMicros,
} from "../core/control/clock-ticks.js"
import { PARK_LANE_BYTES, ParkLaneWord } from "../core/control/park-lane.js"
import { directoryRow, PROCESS_WORDS } from "../proc/directory/admission.js"
import {
  type BoundCpuSlot,
  cpuHalfWords,
  CpuSlotWord,
  extractCpuSeq,
  findFreeSecondaryCpuSlot,
} from "../proc/directory/cpu-slots.js"
import {
  addSlotCpu,
  bindMainCpuSlot,
  bindSecondaryCpuSlot,
  chargeCpuTime,
  childrenCpuTime,
  cpuAccount,
  cpuMicros,
  creditChildCpuTime,
  emptyCpuWord,
  foldImageCpuSlot,
  handOverThreadCpuTime,
  inheritedThreadCpuTime,
  MAX_CPU_MICROS,
  processCpuTime,
  readRawProcessCpu,
} from "../proc/directory/cpu-time.js"
import { directoryState, type DirectoryHandle, returnDirectoryProcess } from "../proc/directory.js"
import { atomicsWait, observeWorkerWrites } from "../proc/intrinsics/core.js"
import { controlLoad, controlStore } from "../core/control/cells.js"
import { OwnerThreads } from "../proc/owner/threads.js"
import { selectOutcome } from "../proc/outcome.js"
import { encodeJobStop, JOB_STOP_ACK_FUTEX } from "../proc/signals.js"
import { ProcessError, ProcessExitKind, Signal } from "../proc/types.js"
import { createWorkerProcessTransport, workerProcessState } from "../proc/worker-client.js"
import { accountOf } from "./fixtures/cpu-time.js"
import { procRows } from "./fixtures/proc-rows.js"

const HOUR_MS = 3_600_000
/** A wait that really sleeps, as briefly as one can. */
const SHORTEST_WAIT_MS = 0.001
/** Ends a wait that should have returned at once. */
const HANG_CAP_MS = 1_000

const cleanup: (() => unknown)[] = []
afterEach(() => {
  for (const step of cleanup.splice(0).toReversed()) step()
})

let nextPublicTid = 10_000

interface TimelineOptions {
  readonly secondary?: boolean
  /** Uptime when the realm's own clock reads zero. Realms disagree after a device sleep. */
  readonly bootAt?: number
}

function activeStartMark(slot: BoundCpuSlot): bigint {
  const ctrl = Atomics.load(slot.words, slot.base + CpuSlotWord.CTRL)
  const half = cpuHalfWords(Number(extractCpuSeq(ctrl) & 1n))
  return Atomics.load(slot.words, slot.base + half.start)
}

/** One image on a clock the test moves. `wait` blocks for `ms`, `run` computes for `ms`. */
function timeline(
  process: DirectoryHandle,
  { secondary = false, bootAt = 0 }: TimelineOptions = {},
) {
  let at = 0
  let waiting = 0
  let reads = 0
  const now = () => {
    reads++
    const read = at
    at += waiting
    waiting = 0
    return read
  }
  const boot = { sinceBoot: () => bootAt + at, bootEpochMs: 0 }
  const lane = new SharedArrayBuffer(PARK_LANE_BYTES)
  let bound: BoundCpuSlot
  if (secondary) {
    const publicTid = nextPublicTid++
    Atomics.store(new Int32Array(lane), ParkLaneWord.SECONDARY_TASK, publicTid)
    const poolIndex = findFreeSecondaryCpuSlot(process.directory)
    if (poolIndex === undefined) throw new Error("secondary CPU pool exhausted")
    const logicalPid = directoryState(process).processIdentity.pid
    bound = bindSecondaryCpuSlot(process, logicalPid, publicTid, poolIndex, boot.sinceBoot())
  } else {
    bound = bindMainCpuSlot(process, boot.sinceBoot())
  }
  let charged = false
  const charge = () => {
    if (charged) return
    charged = true
    foldImageCpuSlot(process, bound, boot.sinceBoot())
  }
  const clock: WorkerCpuClock = startWorkerCpuClock({
    lane,
    laneId: 1,
    process,
    secondary,
    now,
    boot,
  })
  cleanup.push(() => {
    clock.stop()
    charge()
  })
  const word = new Int32Array(new SharedArrayBuffer(4))
  return {
    clock,
    bound,
    /** The process owner's charge, as it stops this image. */
    charge,
    mark: () => activeStartMark(bound),
    lane,
    run: (ms: number) => {
      at += ms
    },
    wait: (ms: number) => {
      waiting = ms
      expect(atomicsWait(word, 0, 0, SHORTEST_WAIT_MS)).toBe("timed-out")
    },
    reads: () => reads,
  }
}

const own = (handle: DirectoryHandle) => processCpuTime(handle.directory, handle.slot, handle.pid)
const machine = (handle: DirectoryHandle) => {
  const totals: number[] = []
  addSlotCpu(handle.directory, totals)
  return totals[handle.slot] ?? 0
}

test("a microsecond start mark is never zero and never reads backwards", () => {
  expect(startMarkMicros(0)).toBe(1n)
  expect(startMarkMicros(9.99)).toBe(9_991n)
  expect(startMarkMicros(10)).toBe(10_001n)
  expect(startMarkMicros(-HOUR_MS)).toBe(1n)
  expect(microsSinceMark(startMarkMicros(0), 25)).toBe(25_000n)
  expect(microsSinceMark(startMarkMicros(HOUR_MS), 25)).toBe(0n)
  expect(microsSinceMark(NOT_RUNNING_MICROS, HOUR_MS)).toBe(0n)
})

test("a stretch that starts in the first 10 ms after boot is counted", () => {
  const { root } = procRows(1, 1)
  const image = timeline(root)
  expect(image.mark()).not.toBe(NOT_RUNNING_MICROS)
  image.run(5)
  image.wait(100)
  expect(own(root)).toBe(5_000)
  expect(image.mark()).not.toBe(NOT_RUNNING_MICROS)
})

test("stretches far shorter than 10 ms add up exactly", () => {
  const { root } = procRows(1, 1)
  const image = timeline(root, { bootAt: HOUR_MS })
  for (let count = 0; count < 2_000; count++) {
    image.run(0.3)
    image.wait(7.7)
  }
  expect(own(root)).toBe(600_000)
  expect(machine(root)).toBe(600_000)
  expect(image.clock.threadTime()).toBe(600_000)
})

test("waiting takes no time, and a reading settles the stretch so far", () => {
  const { root } = procRows(1, 1)
  const { clock, run, wait, mark } = timeline(root)
  wait(HOUR_MS)
  expect(clock.processTime()).toBe(0)
  run(40)
  expect(own(root)).toBe(0)
  expect(clock.processTime()).toBe(40_000)
  expect(own(root)).toBe(40_000)
  run(2)
  expect(clock.threadTime()).toBe(42_000)
  wait(HOUR_MS)
  run(3)
  clock.stop()
  expect(own(root)).toBe(45_000)
  expect(mark()).toBe(NOT_RUNNING_MICROS)
})

test("a wait that returns at once reads no clock and belongs to the running stretch", () => {
  const { root } = procRows(1, 1)
  const { clock, run, reads, mark } = timeline(root)
  const word = new Int32Array(new SharedArrayBuffer(4))
  const wide = new BigInt64Array(new SharedArrayBuffer(8))
  const [started, began] = [reads(), mark()]
  run(4)
  expect(atomicsWait(word, 0, 1)).toBe("not-equal")
  expect(atomicsWait(wide, 0, 1n)).toBe("not-equal")
  expect(atomicsWait(word, 0, 0, 0)).toBe("timed-out")
  expect([reads(), mark()]).toEqual([started, began])
  expect(own(root)).toBe(0)
  expect(clock.processTime()).toBe(4_000)
})

test("a wait that found another value returns even if the value changes back", () => {
  const { root } = procRows(1, 1)
  const { clock, run, reads, mark } = timeline(root)
  const word = new Int32Array(new SharedArrayBuffer(4)).fill(1)
  const order: string[] = []
  // The writer parks after the comparison and before anything could sleep.
  observeWorkerWrites({
    park: () => {
      Atomics.store(word, 0, 0)
      order.push("park")
      return true
    },
    resume: () => void order.push("resume"),
    acknowledgeDrain() {},
    leavePark() {},
    tryResume: () => true,
    checkpoint() {},
    refuse() {},
  })
  cleanup.push(() => observeWorkerWrites(undefined))
  const [started, began] = [reads(), mark()]
  run(4)
  expect(atomicsWait(word, 0, 0, HANG_CAP_MS)).toBe("not-equal")
  expect(order).toEqual(["park", "resume"])
  expect([reads(), mark()]).toEqual([started, began])
  expect(clock.processTime()).toBe(4_000)
})

test("a wait that sleeps is accounted however its expected value is written", () => {
  const { root } = procRows(1, 1)
  const { run, reads } = timeline(root)
  const word = new Int32Array(new SharedArrayBuffer(4)).fill(-1)
  const wide = new BigInt64Array(new SharedArrayBuffer(8)).fill(-1n)
  const before = reads()
  run(1)
  expect(atomicsWait(word, 0, 0xffff_ffff, SHORTEST_WAIT_MS)).toBe("timed-out")
  expect(atomicsWait(wide, 0, 0xffff_ffff_ffff_ffffn, SHORTEST_WAIT_MS)).toBe("timed-out")
  expect(reads()).toBe(before + 4)
  expect(own(root)).toBe(1_000)
})

test("images whose clocks disagree by an hour still add only what they ran", () => {
  const { root } = procRows(1, 1)
  let last = 0
  for (const bootAt of [HOUR_MS, 0, 2 * HOUR_MS, 5]) {
    const { clock, run, wait, charge } = timeline(root, { secondary: true, bootAt })
    run(10)
    wait(10)
    run(5)
    expect(clock.processTime()).toBe(last + 15_000)
    expect(clock.threadTime()).toBe(15_000)
    last = clock.processTime()
    clock.stop()
    charge()
  }
  expect(own(root)).toBe(60_000)
})

test("each thread's clock is its own, and the process clock holds both", () => {
  const { root } = procRows(1, 1)
  const main = timeline(root)
  main.run(30)
  main.clock.stop()
  const thread = timeline(root, { secondary: true })
  thread.run(12)
  expect(thread.clock.threadTime()).toBe(12_000)
  expect(thread.clock.processTime()).toBe(42_000)
})

test("exec hands the calling thread's time to the new main thread, and not to its siblings", () => {
  const { root } = procRows(1, 1)
  const main = timeline(root)
  main.run(30)
  main.clock.stop()
  main.charge()
  const caller = timeline(root, { secondary: true })
  caller.run(12)
  handOverThreadCpuTime(accountOf(root), caller.clock.threadTime())
  caller.clock.stop()
  caller.charge()
  const next = timeline(root)
  next.run(1)
  expect(next.clock.threadTime()).toBe(13_000)
  expect(next.clock.processTime()).toBe(43_000)
  next.clock.stop()
  next.charge()
  expect(timeline(root, { secondary: true }).clock.threadTime()).toBe(0)
})

test("a Worker killed inside a stretch is charged for it once", () => {
  const { root } = procRows(1, 1)
  const image = timeline(root)
  image.run(50)
  image.charge()
  expect(own(root)).toBe(50_000)
  // The kill did not land yet: the Worker reaches a wait, whose stretch the owner already took.
  image.run(20)
  image.wait(10)
  expect(own(root)).toBe(50_000)
  image.run(20)
  image.charge()
  expect(own(root)).toBe(50_000)
})

test("a Worker killed while it waits, or after owner seal, adds nothing more", () => {
  const { root } = procRows(1, 1)
  const image = timeline(root)
  image.run(50)
  image.wait(10)
  image.clock.stop()
  image.charge()
  expect(own(root)).toBe(50_000)
  const killed = timeline(root)
  killed.run(50)
  killed.charge()
  expect(own(root)).toBe(100_000)
  killed.run(25)
  killed.clock.settle()
  killed.clock.stop()
  killed.charge()
  expect(own(root)).toBe(100_000)
})

test("the owner never charges less than nothing or more than the image's age", () => {
  const { root } = procRows(1, 1)
  let now = 1_000
  const clock = { sinceBoot: () => now, bootEpochMs: 0 }
  const stop = (mark: bigint, ranMs: number) => {
    const bound = bindMainCpuSlot(root, clock.sinceBoot())
    Atomics.store(bound.words, bound.base + CpuSlotWord.HALF_0_START, mark)
    now += ranMs
    const before = own(root)!
    foldImageCpuSlot(root, bound, clock.sinceBoot())
    return own(root)! - before
  }
  expect(stop(startMarkMicros(HOUR_MS), 500)).toBe(0)
  expect(stop(startMarkMicros(0), 70)).toBe(70_000)
  expect(stop(NOT_RUNNING_MICROS, 70)).toBe(0)
})

test("a late add lands on an uncollected process and is dropped once its row is reused", () => {
  const rows = procRows(1, 1, 2)
  const child = rows.add(2, 2)
  const image = timeline(child)
  image.run(10)
  rows.exit(child)
  image.wait(10)
  expect(own(child)).toBe(10_000)
  image.charge()
  rows.reap(child)
  returnDirectoryProcess(child)
  const next = rows.add(3, 3)
  expect(next.slot).toBe(child.slot)
  image.run(10)
  image.wait(10)
  expect(own(next)).toBe(0)
  expect(own(child)).toBeUndefined()
  expect(machine(next)).toBe(10_000)
})

test("a separate-memory thread charges its leader and goes on alone once the leader is gone", () => {
  const rows = procRows(1, 1)
  const leader = rows.add(2, 2)
  chargeCpuTime(accountOf(leader), directoryRow(leader.directory, leader.slot), 5_000)
  // The leader's program came from an exec; its new thread still starts its own time at zero.
  handOverThreadCpuTime(accountOf(leader), 9_000)
  const thread = rows.thread(leader, 3)
  const { clock, run } = timeline(thread)
  run(10)
  expect(clock.processTime()).toBe(15_000)
  expect(own(leader)).toBe(15_000)
  expect(machine(thread)).toBe(10_000)
  rows.exit(leader)
  rows.reap(leader)
  returnDirectoryProcess(leader)
  expect(rows.add(4, 4).slot).toBe(leader.slot)
  run(7)
  expect(clock.processTime()).toBe(22_000)
  expect(clock.processTime()).toBe(22_000)
  expect(clock.threadTime()).toBe(17_000)
})

test("a full word stays full and keeps its pid, and a pid needs only its low 15 bits", () => {
  const pid = 0x7fff_ffff
  const words = () =>
    new BigInt64Array(new SharedArrayBuffer(PROCESS_WORDS * BigInt64Array.BYTES_PER_ELEMENT))
  const row = words()
  const account = cpuAccount(row, pid)
  row.fill(emptyCpuWord(pid))
  chargeCpuTime(account, words(), MAX_CPU_MICROS - 1)
  chargeCpuTime(account, words(), 50)
  creditChildCpuTime(account, MAX_CPU_MICROS)
  creditChildCpuTime(account, MAX_CPU_MICROS)
  expect(readRawProcessCpu(account)).toBe(MAX_CPU_MICROS)
  expect(childrenCpuTime(account)).toBe(MAX_CPU_MICROS)
  expect(cpuMicros(emptyCpuWord(pid), pid)).toBe(0)
  expect(cpuMicros(emptyCpuWord(pid), pid - 1)).toBeUndefined()
  expect(cpuMicros(emptyCpuWord(pid - 1), pid)).toBeUndefined()
  expect(cpuMicros(emptyCpuWord(pid), pid - 0x8000)).toBe(0)
})

/** A process of two started threads, with keys 1 and 2, and the owner's record of them. */
function threadedProcess() {
  const transport = createWorkerProcessTransport({ capacity: 4 })
  const handle = { directory: transport.directory, slot: transport.slot, pid: transport.pid }
  const epoch = controlLoad(workerProcessState(transport).imageAdmission, 0)
  const parkLane = () => new SharedArrayBuffer(PARK_LANE_BYTES)
  let nextTask = 100
  const threads = new OwnerThreads({ allocateTaskId: () => nextTask++, jobStopped: () => false })
  threads.registerMain({ key: 1, handle, generation: epoch, parkLane: parkLane() })
  threads.bindThread(threads.reserveThread(handle, epoch), { key: 2, parkLane: parkLane() })
  threads.settlePermits(handle.pid)
  return { transport, handle, epoch, threads, account: accountOf(handle) }
}

test("of two threads racing exec, only the winner leaves its time to the new program", () => {
  const { handle, epoch, threads, account } = threadedProcess()
  // A caller's Worker reports its own time; a value that is not whole microseconds leaves nothing.
  handOverThreadCpuTime(account, 1.5)
  expect(inheritedThreadCpuTime(account)).toBe(0)
  threads.sealExec(handle, 2, epoch, 0n, 12_000)
  expect(() => threads.sealExec(handle, 1, epoch, 0n, 50_000)).toThrow(ProcessError)
  expect(inheritedThreadCpuTime(account)).toBe(12_000)
})

test("an exec that loses to the process's exit leaves no time behind", () => {
  const { transport, handle, epoch, threads, account } = threadedProcess()
  const exit = { kind: ProcessExitKind.EXITED, code: 0 }
  expect(selectOutcome(workerProcessState(transport).signals.outcome, exit)).toMatchObject(exit)
  expect(() => threads.sealExec(handle, 2, epoch, 0n, 12_000)).toThrow(ProcessError)
  expect(inheritedThreadCpuTime(account)).toBe(0)
})

const STOP_TOKEN = 5

/** A stop controller that notes what its acknowledgement word holds when it settles and when it checks. */
function stoppable() {
  const jobStop = new Int32Array(new SharedArrayBuffer(4))
  const ack = new Int32Array(new SharedArrayBuffer(4))
  const settled: number[] = []
  const checked: number[] = []
  const stop = createJobStopController(
    undefined,
    () => true,
    () => {
      checked.push(controlLoad(ack, 0))
      // Continue at once, so a parked image returns.
      controlStore(jobStop, 0, 0)
    },
    undefined,
    () => void settled.push(controlLoad(ack, 0)),
  )
  stop.bind(jobStop, ack, undefined)
  const arm = () => controlStore(jobStop, 0, encodeJobStop(Signal.SIGSTOP, STOP_TOKEN))
  return { stop, ack, settled, checked, arm }
}

test("a parking image charges its stretch before it acknowledges the stop", () => {
  const { stop, settled, checked, arm } = stoppable()
  arm()
  stop.parkWhileStopped()
  expect(settled).toEqual([0])
  expect(checked[0]).toBe(STOP_TOKEN)
})

test("an image draining input charges its stretch before it acknowledges the stop", () => {
  const { stop, ack, settled, arm } = stoppable()
  arm()
  stop.acknowledgeDrain()
  expect(settled).toEqual([0])
  expect(controlLoad(ack, 0)).toBe(STOP_TOKEN)
})

test("an image entering a futex wait charges its stretch before it counts as stopped", () => {
  const { stop, ack, settled } = stoppable()
  expect(stop.onFutexWaitEnter()).toBe(true)
  expect(settled).toEqual([0])
  expect(controlLoad(ack, 0)).toBe(JOB_STOP_ACK_FUTEX)
})
