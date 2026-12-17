import { bootClock, type BootClock } from "../../core/control/boot-clock.js"
import { NOT_RUNNING, startMark, wholeMicros } from "../../core/control/clock-ticks.js"
import type { CpuClock } from "../../core/control/cpu-clock.js"
import { IMAGE_INACTIVE, parkLaneStartMark, ParkLaneWord } from "../../core/control/park-lane.js"
import {
  chargeCpuTime,
  childrenCpuTime,
  cpuAccount,
  type CpuAccount,
  handOverThreadCpuTime,
  inheritedThreadCpuTime,
  processCpuTime,
} from "../../proc/directory/cpu-time.js"
import { directoryRow } from "../../proc/directory/admission.js"
import { directoryState, peekDirectoryProcess, type DirectoryHandle } from "../../proc/directory.js"
import {
  atomicsExchange,
  atomicsStore,
  Int32ArrayConstructor,
  observeWorkerParks,
} from "../../proc/intrinsics.ts"

export interface WorkerCpuClockOptions {
  readonly lane: SharedArrayBuffer
  readonly laneId: number
  readonly process: DirectoryHandle
  /** A secondary thread of `process`: its own clock starts at zero, also after an exec. */
  readonly secondary: boolean
  /** The realm's monotonic clock in milliseconds. */
  readonly now: () => number
  readonly boot?: BootClock
}

export interface WorkerCpuClock extends CpuClock {
  stop(): void
}

/** A separate-memory thread charges its leader, as long as the leader has a row. */
function chargedAccount(process: DirectoryHandle): CpuAccount {
  const state = directoryState(process)
  const leader =
    state.processKind === "thread"
      ? peekDirectoryProcess(process.directory, state.processIdentity.pid)
      : undefined
  const charged = leader ?? state
  return cpuAccount(directoryRow(process.directory, charged.slot), charged.pid)
}

/**
 * Measure this image's stretches of running. Each is timed from its exact start on this realm's
 * own clock; the coarse mark in the lane only serves the process owner and `/proc`.
 */
export function startWorkerCpuClock(options: WorkerCpuClockOptions): WorkerCpuClock {
  const { lane, laneId, process, now } = options
  const words = new Int32ArrayConstructor(lane)
  const mark = parkLaneStartMark(lane)
  const machine = directoryRow(process.directory, process.slot)
  const account = chargedAccount(process)
  const bootOffset = (options.boot ?? bootClock).sinceBoot() - now()
  let running = false
  let began = 0
  let threadUsed = options.secondary ? 0 : inheritedThreadCpuTime(account)
  /** The last process time read, and this thread's time then. */
  let processSeen = 0
  let threadSeen = 0

  const begin = () => {
    const at = now()
    began = wholeMicros(at)
    running = true
    atomicsStore(mark, 0, startMark(at + bootOffset))
  }
  /** End the current stretch at `at`, leaving `next` as the mark. */
  const charge = (at: number, next: number) => {
    const duration = at - began
    began = at
    threadUsed += duration
    if (atomicsExchange(mark, 0, next) !== NOT_RUNNING) chargeCpuTime(account, machine, duration)
  }
  const end = () => {
    if (!running) return
    running = false
    charge(wholeMicros(now()), NOT_RUNNING)
  }
  /** Charge the stretch so far and go on running. */
  const settle = () => {
    if (!running) return
    const at = now()
    charge(wholeMicros(at), startMark(at + bootOffset))
  }

  begin()
  atomicsStore(words, ParkLaneWord.ACTIVITY, laneId)
  observeWorkerParks({
    park: () => {
      end()
      atomicsStore(words, ParkLaneWord.ACTIVITY, -laneId)
    },
    resume: () => {
      begin()
      atomicsStore(words, ParkLaneWord.ACTIVITY, laneId)
    },
  })
  return {
    processTime: () => {
      settle()
      // A thread that outlives its process's row goes on from the last time it read.
      processSeen = processCpuTime(account) ?? processSeen + threadUsed - threadSeen
      threadSeen = threadUsed
      return processSeen
    },
    threadTime: () => {
      settle()
      return threadUsed
    },
    childrenTime: () => childrenCpuTime(account) ?? 0,
    settle,
    handOver: () => {
      settle()
      handOverThreadCpuTime(account, threadUsed)
    },
    stop: () => {
      observeWorkerParks(undefined)
      end()
      atomicsStore(words, ParkLaneWord.ACTIVITY, IMAGE_INACTIVE)
    },
  }
}
