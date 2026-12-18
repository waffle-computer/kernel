import { bootClock, type BootClock } from "../../core/control/boot-clock.js"
import { NOT_RUNNING, startMark, wholeMicros } from "../../core/control/clock-ticks.js"
import type { CpuClock } from "../../core/control/cpu-clock.js"
import { IMAGE_INACTIVE, parkLaneStartMark, ParkLaneWord } from "../../core/control/park-lane.js"
import {
  chargeCpuTime,
  childrenCpuTime,
  cpuAccount,
  type CpuAccount,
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

/**
 * The account an image charges, and whether the image is a separate-memory thread. Such a thread
 * charges its leader, as long as the leader has a row.
 */
function chargedAccount(process: DirectoryHandle): { account: CpuAccount; thread: boolean } {
  const state = directoryState(process)
  const thread = state.processKind === "thread"
  const leader = thread
    ? peekDirectoryProcess(process.directory, state.processIdentity.pid)
    : undefined
  const charged = leader ?? state
  const account = cpuAccount(directoryRow(process.directory, charged.slot), charged.pid)
  return { account, thread }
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
  const { account, thread } = chargedAccount(process)
  const bootOffset = (options.boot ?? bootClock).sinceBoot() - now()
  let running = false
  let began = 0
  // Only a main thread goes on from the thread whose exec started its program.
  let threadUsed = options.secondary || thread ? 0 : inheritedThreadCpuTime(account)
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
  /** Charge the stretch so far and go on running. Less than a microsecond waits for the next. */
  const settle = () => {
    if (!running) return
    const at = now()
    const micros = wholeMicros(at)
    if (micros > began) charge(micros, startMark(at + bootOffset))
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
    stop: () => {
      observeWorkerParks(undefined)
      end()
      atomicsStore(words, ParkLaneWord.ACTIVITY, IMAGE_INACTIVE)
    },
  }
}
