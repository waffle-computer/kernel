import { bootClock, type BootClock } from "../../core/control/boot-clock.js"
import { NOT_RUNNING_MICROS, startMarkMicros, wholeMicros } from "../../core/control/clock-ticks.js"
import type { CpuClock } from "../../core/control/cpu-clock.js"
import { IMAGE_INACTIVE, ParkLaneWord } from "../../core/control/park-lane.js"
import { directoryRow } from "../../proc/directory/admission.js"
import {
  type BoundCpuSlot,
  CPU_PUBLISH_SEQ_MASK,
  cpuHalfWords,
  CpuSlotPhase,
  CpuSlotWord,
  extractCpuGen,
  extractCpuPhase,
  extractCpuSeq,
  locateMainCpuSlot,
  locateSecondaryCpuSlot,
  packCpuCtrl,
} from "../../proc/directory/cpu-slots.js"
import {
  childrenCpuTime,
  cpuAccount,
  type CpuAccount,
  inheritedThreadCpuTime,
  MAX_CPU_MICROS,
  processCpuTime,
} from "../../proc/directory/cpu-time.js"
import { directoryState, peekDirectoryProcess, type DirectoryHandle } from "../../proc/directory.js"
import {
  atomicsCompareExchange,
  atomicsLoad,
  atomicsStore,
  BigIntConstructor,
  Int32ArrayConstructor,
  observeWorkerParks,
} from "../../proc/intrinsics.ts"

/** Optional typed test seams for deterministic pause-point testing in `WorkerCpuClock`. */
export interface WorkerCpuClockHooks {
  /** Invoked inside `settle()` after writing the inactive half and before `CAS(CTRL)`. */
  readonly beforePublishCas?: () => void
  /** Invoked inside `settle()` immediately after `CAS(CTRL)` succeeds. */
  readonly afterPublishCas?: () => void
}

export interface WorkerCpuClockOptions {
  readonly lane: SharedArrayBuffer
  readonly laneId: number
  readonly process: DirectoryHandle
  /** A secondary thread of `process`: its own clock starts at zero, also after an exec. */
  readonly secondary: boolean
  /** The realm's monotonic clock in milliseconds. */
  readonly now: () => number
  readonly boot?: BootClock
  /** Pre-bound slot handle (for tests); otherwise located from `process.directory`. */
  readonly boundSlot?: BoundCpuSlot
  /** Optional typed test seams. */
  readonly hooks?: WorkerCpuClockHooks
}

export interface WorkerCpuClock extends CpuClock {
  stop(): void
}

/**
 * The logical leader a process charges, and whether this image runs on a separate-memory thread
 * row. When a typed thread outlives its leader, `leader` is undefined and `processTime()`
 * advances monotonically from its last observation.
 */
function chargedLeader(process: DirectoryHandle): {
  readonly account: CpuAccount
  readonly leader: { readonly slot: number; readonly pid: number } | undefined
  readonly thread: boolean
} {
  const state = directoryState(process)
  const thread = state.processKind === "thread"
  const leaderRow = thread
    ? peekDirectoryProcess(process.directory, state.processIdentity.pid)
    : state
  const charged = leaderRow ?? state
  const account = cpuAccount(directoryRow(process.directory, charged.slot), charged.pid)
  const leader = leaderRow ? { slot: leaderRow.slot, pid: leaderRow.pid } : undefined
  return { account, leader, thread }
}

function clampSettledBigInt(micros: number): bigint {
  if (micros <= 0) return 0n
  return BigIntConstructor(micros > MAX_CPU_MICROS ? MAX_CPU_MICROS : micros)
}

function resolveBoundSlot(
  options: WorkerCpuClockOptions,
  parkWords: Int32Array,
): BoundCpuSlot | undefined {
  if (options.boundSlot) return options.boundSlot
  const { process, secondary } = options
  if (!secondary) return locateMainCpuSlot(process.directory, process.slot)
  const publicTid = atomicsLoad(parkWords, ParkLaneWord.SECONDARY_TASK)
  return locateSecondaryCpuSlot(process.directory, process.slot, process.pid, publicTid)
}

/**
 * Measure this image's stretches of running into its owner-bound two-half ping-pong slot inside
 * `ProcessDirectory`. The Worker never writes `PROCESS_CPU`, `SLOT_CPU`, or `PROCESS_CPU_FOLD_SEQ`;
 * a single 64-bit `CAS(CTRL)` commits `(slotSettled, nextStart)` together.
 */
export function startWorkerCpuClock(options: WorkerCpuClockOptions): WorkerCpuClock {
  const { lane, laneId, process, now } = options
  const words = new Int32ArrayConstructor(lane)
  const boot = options.boot ?? bootClock
  const { account, leader, thread } = chargedLeader(process)
  const slot = resolveBoundSlot(options, words)
  let sealed = slot === undefined
  let running = false
  let began = 0
  // Only a main thread inherits the calling thread's time across exec; `slotSettled` always starts
  // at 0 so `leader[PROCESS_CPU] + mainSlot.SETTLED` never double-counts inherited time.
  let threadUsed = options.secondary || thread ? 0 : inheritedThreadCpuTime(account)
  let slotSettled = 0
  /** The last process time read, and this thread's time then. */
  let processSeen = 0
  let threadSeen = threadUsed

  const publish = (nextStart: bigint, invokeHooks: boolean) => {
    if (sealed || !slot) return
    const ctrlIndex = slot.base + CpuSlotWord.CTRL
    const cur = atomicsLoad(slot.words, ctrlIndex)
    if (extractCpuGen(cur) !== slot.gen || extractCpuPhase(cur) !== CpuSlotPhase.LIVE) {
      sealed = true
      return
    }
    const nextSeq = (extractCpuSeq(cur) + 1n) & CPU_PUBLISH_SEQ_MASK
    const inactive = cpuHalfWords(nextSeq & 1n)
    atomicsStore(slot.words, slot.base + inactive.settled, clampSettledBigInt(slotSettled))
    atomicsStore(slot.words, slot.base + inactive.start, nextStart)
    if (invokeHooks) options.hooks?.beforePublishCas?.()
    const nextCtrl = packCpuCtrl(slot.gen, nextSeq, CpuSlotPhase.LIVE)
    if (atomicsCompareExchange(slot.words, ctrlIndex, cur, nextCtrl) !== cur) {
      sealed = true
      return
    }
    if (invokeHooks) options.hooks?.afterPublishCas?.()
  }

  const begin = () => {
    began = wholeMicros(now())
    running = true
    publish(startMarkMicros(boot.sinceBoot()), false)
  }

  const charge = (atMicros: number, nextStart: bigint, invokeHooks: boolean) => {
    const duration = atMicros - began
    began = atMicros
    if (duration > 0) {
      threadUsed += duration
      slotSettled += duration
    }
    publish(nextStart, invokeHooks)
  }

  const end = () => {
    if (!running) return
    running = false
    charge(wholeMicros(now()), NOT_RUNNING_MICROS, false)
  }

  /** Commit the stretch so far and keep running. Less than a microsecond waits for the next. */
  const settle = () => {
    if (!running) return
    const micros = wholeMicros(now())
    if (micros > began) charge(micros, startMarkMicros(boot.sinceBoot()), true)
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
      const current = leader
        ? processCpuTime(process.directory, leader.slot, leader.pid)
        : undefined
      // Monotonic fallback if the leader row was collected or `rowFoldSeq` exhausted retries.
      if (current === undefined) processSeen += threadUsed - threadSeen
      else if (current > processSeen) processSeen = current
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
