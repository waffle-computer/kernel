import { ticksSinceMark } from "../../core/control/clock-ticks.js"
import type { ContextKey } from "../types.js"
import {
  IMAGE_INACTIVE,
  MAIN_IMAGE,
  ParkLaneWord,
  PermitState,
} from "../../core/control/park-lane.js"
import { Errno, VfsErrnoError } from "../errno.js"
import type { FsContext } from "../kernel/process-table.js"
import type { CreatorLane } from "./lane-layout.js"
import { type AttachedLaneState, imageParkLane } from "./dispatcher-state.js"

export interface ExecutionCounts {
  tasks: number
  running: number
}

const EMPTY_COMM = new Uint8Array(0)

function secondaryId(lane: AttachedLaneState): number | undefined {
  const words = imageParkLane(lane)
  return words ? Atomics.load(words, ParkLaneWord.SECONDARY_TASK) : undefined
}

/** Only the lane named by the image can count it. A cloned handle on another lane is an alias. */
function imageActivity(lane: AttachedLaneState): number {
  const words = imageParkLane(lane)
  if (!words) return IMAGE_INACTIVE
  const activity = Atomics.load(words, ParkLaneWord.ACTIVITY)
  return Math.abs(activity) === lane.view.laneId ? activity : IMAGE_INACTIVE
}

/** A guest waits for its own procfs reply while the kernel is executing its read. */
function matchesParkedImage(
  lane: AttachedLaneState,
  secondary: number,
  reader?: AbortSignal,
): boolean {
  const words = imageParkLane(lane)
  if (!words) return false
  if (reader && lane.cancelController?.signal === reader) return false
  if (imageActivity(lane) >= IMAGE_INACTIVE) return false
  const permit = secondary === MAIN_IMAGE ? PermitState.GRANTED : PermitState.ENTERED
  return (
    Atomics.load(words, ParkLaneWord.PERMIT) === permit &&
    Atomics.load(words, ParkLaneWord.SECONDARY_TASK) === secondary
  )
}

/** Read the dispatcher's live guest attachments without retaining a lane after detach. */
export class ExecutionActivity {
  constructor(
    private readonly lanes: ReadonlyMap<number, AttachedLaneState>,
    private readonly current: (lane: AttachedLaneState) => boolean,
  ) {}

  /** A start section can spawn before ENTERED. Attachment identity is independent of activity. */
  inheritComm(creator: CreatorLane, context: FsContext): Uint8Array {
    const lane = this.lanes.get(creator.laneId)
    if (
      !lane ||
      lane.attachGeneration !== creator.generation ||
      !this.current(lane) ||
      lane.activeContextKey !== context.contextKey ||
      lane.baseContextKey !== context.contextKey ||
      lane.processGeneration !== context.incarnation
    )
      throw new VfsErrnoError(Errno.ESRCH, "Thread creator is no longer attached")
    if (lane.comm) return lane.comm
    if (secondaryId(lane) !== MAIN_IMAGE)
      throw new VfsErrnoError(Errno.ESRCH, "Thread creator has no name binding")
    return context.image?.comm ?? EMPTY_COMM
  }

  /** Join the owner's published ID to the exact named attachment, even before guest entry. */
  secondary(contextKey: ContextKey, tid: number): AttachedLaneState | undefined {
    for (const lane of this.lanes.values()) {
      if (
        lane.comm &&
        lane.activeContextKey === contextKey &&
        secondaryId(lane) === tid &&
        this.current(lane)
      )
        return lane
    }
    return undefined
  }

  /** A framed control write can finish after its requesting image has retired. */
  writer(contextKey: ContextKey, signal: AbortSignal): number | undefined {
    for (const lane of this.lanes.values()) {
      if (
        lane.cancelController?.signal !== signal ||
        lane.activeContextKey !== contextKey ||
        !this.current(lane)
      )
        continue
      if (!lane.comm) return MAIN_IMAGE
      const tid = secondaryId(lane)
      return tid === MAIN_IMAGE ? undefined : tid
    }
    return undefined
  }

  /** Load follows the image that owns the lane, including during a private fork. */
  counts(): ReadonlyMap<ContextKey, ExecutionCounts> {
    const counts = new Map<ContextKey, ExecutionCounts>()
    for (const lane of this.lanes.values()) {
      if (!this.current(lane)) continue
      const activity = imageActivity(lane)
      if (activity === IMAGE_INACTIVE) continue
      const entry = counts.get(lane.baseContextKey) ?? { tasks: 0, running: 0 }
      entry.tasks++
      if (activity > IMAGE_INACTIVE) entry.running++
      counts.set(lane.baseContextKey, entry)
    }
    return counts
  }

  /**
   * Ticks each of a context's images has run since its last wait, one entry per image. `/proc` adds
   * them to the time their process has finished, so a busy loop shows while it runs. Nothing stores
   * them.
   */
  runningTicks(sinceBootMs: number): ReadonlyMap<ContextKey, readonly number[]> {
    const ticks = new Map<ContextKey, number[]>()
    for (const lane of this.lanes.values()) {
      const words = imageParkLane(lane)
      if (!words || !this.current(lane) || imageActivity(lane) <= IMAGE_INACTIVE) continue
      const mark = Atomics.load(words, ParkLaneWord.START_MARK) >>> 0
      const ran = ticksSinceMark(mark, sinceBootMs)
      const context = ticks.get(lane.baseContextKey)
      if (context) context.push(ran)
      else ticks.set(lane.baseContextKey, [ran])
    }
    return ticks
  }

  /** Task state follows the active context, including a child borrowing its parent's lane. */
  taskParked(contextKey: ContextKey, secondary: number, reader?: AbortSignal): boolean {
    for (const lane of this.lanes.values()) {
      if (lane.activeContextKey !== contextKey || !this.current(lane)) continue
      if (matchesParkedImage(lane, secondary, reader)) return true
    }
    return false
  }
}
