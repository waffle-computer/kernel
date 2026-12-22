import type { SecondaryTask } from "../../proc/abi.js"
import type { RuntimeWorkerRequest, RuntimeWorkerState } from "./contracts.js"
import { awaitStartPermit } from "../../core/control/park-lane.js"
import type { ControlCells } from "../../proc/control.js"
import { epochAdmits, isArbiterExiting } from "../../proc/directory/arbiter.js"

/** An image's epoch: its process row's arbiter and image admission, and its own generation. */
export interface ImageEpoch {
  readonly row: {
    readonly signals: { readonly arbiter: ControlCells }
    readonly imageAdmission: ControlCells
  }
  readonly generation: number
}

/**
 * Park on the image's start permit in `lane`. A grant starts the image only when the image's own
 * read of its epoch still admits it: the owner checks the epoch and grants in two steps, and an
 * exit or exec seal can land between them. An image without a process row has no epoch to confirm.
 */
export function awaitImageStart(
  lane: SharedArrayBuffer,
  epoch: ImageEpoch | undefined,
  stopped: () => boolean,
): boolean {
  const admits = () =>
    !epoch || epochAdmits(epoch.row.signals.arbiter, epoch.row.imageAdmission, epoch.generation)
  return awaitStartPermit(lane, stopped, admits)
}

/** The image's own view of its start permit: whether it was granted, and so for which thread. */
export class ImagePermit {
  #tid: number | undefined

  constructor(
    private readonly request: RuntimeWorkerRequest,
    private readonly ownTid: number,
  ) {}

  /** The image's thread once it may start. An exec seen before could be the one that launched it. */
  get tid(): number | undefined {
    return this.#tid
  }

  readonly granted = (): boolean => this.#tid !== undefined

  /** The hidden wake gate already observed this image's owner grant. */
  adoptWake(): void {
    this.#tid = this.ownTid
  }

  /** `startPermitted`, recording a grant. */
  await(
    state: RuntimeWorkerState | null,
    check: () => void,
    secondaryTask?: SecondaryTask,
  ): boolean {
    if (!startPermitted(this.request, state, check, secondaryTask)) return false
    this.#tid = this.ownTid
    return true
  }
}

/**
 * An image registered with a process owner runs no guest code before the owner grants its start
 * permit and the image's own read of its epoch confirms the grant. A refusal while the process
 * exits leaves the outcome to the exit's claimant.
 */
function startPermitted(
  req: RuntimeWorkerRequest,
  runtimeState: RuntimeWorkerState | null,
  checkFatal: () => void,
  secondaryTask: SecondaryTask | undefined,
): boolean {
  if (req.threadEntry && (!req.runtimeProcess || !req.parkLane || !req.processOwner))
    throw new Error("secondary thread requires a process and an owner start permit")
  if (!req.parkLane || !req.processOwner) return true
  const stopped = () => {
    checkFatal()
    return false
  }
  const epoch =
    runtimeState && req.runtimeProcess
      ? { row: runtimeState, generation: req.runtimeProcess.generation }
      : undefined
  if (awaitImageStart(req.parkLane, epoch, stopped)) {
    secondaryTask?.bind(req.parkLane)
    return true
  }
  checkFatal()
  if (runtimeState && isArbiterExiting(runtimeState.signals.arbiter)) return false
  throw new Error("the process owner refused this image's start")
}
