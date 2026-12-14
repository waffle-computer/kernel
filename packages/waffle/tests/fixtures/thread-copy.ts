import { allocateSharedControl } from "../../memory/control.js"
import {
  COPY_CONTROL_BYTES,
  PARK_LANE_BYTES,
  CopyWord,
  ParkLaneWord,
} from "../../core/control/park-lane.js"
import { OwnerThreads } from "../../proc/owner/threads.js"
import { createWorkerProcessTransport, workerProcessState } from "../../proc/worker-client.js"
import { controlLoad } from "../../proc/control.js"

export const ATTEMPT = 19

/** Real directory, owner admission, and the buffers sent to one image per lane. */
export function threadCopy() {
  const transport = createWorkerProcessTransport({ capacity: 4 })
  const row = workerProcessState(transport)
  const generation = controlLoad(row.imageAdmission)
  let next = 20
  let stopped = false
  let expiry: (() => void) | undefined
  const holds = new Map<number, Promise<void>>()
  const threads = new OwnerThreads({
    holdForCopy(key, released) {
      holds.set(key, released)
      void released.then(() => holds.delete(key))
    },
    allocateTaskId: () => next++,
    jobStopped: () => stopped,
    armCopyTimeout: (expire) => {
      expiry = expire
      return () => {
        expiry = undefined
      }
    },
  })
  const lane = () => {
    const parkLane = allocateSharedControl(PARK_LANE_BYTES)
    const copyControl = allocateSharedControl(COPY_CONTROL_BYTES)
    const control = new Int32Array(copyControl)
    const park = new Int32Array(parkLane)
    return {
      key: next++,
      handle: transport,
      generation,
      parkLane,
      copyControl,
      control,
      park,
      request: () => Atomics.load(control, CopyWord.REQUEST),
      permit: () => Atomics.load(park, ParkLaneWord.PERMIT),
    }
  }
  const main = lane()
  threads.registerMain(main)
  const add = () => {
    const peer = lane()
    const reservation = threads.reserveThread(transport, generation)
    const image = threads.bindThread(reservation, peer)
    threads.grantPermit(peer.key)
    return { ...peer, image }
  }
  const abort = new AbortController()
  const copy = <T>(operation: (signal: AbortSignal) => Promise<T>, caller = main) =>
    threads.withCopyFence(caller, ATTEMPT, abort.signal, operation)
  return {
    main,
    holds,
    row,
    add,
    threads,
    copy,
    abort,
    expire: () => expiry!(),
    armed: () => expiry !== undefined,
    stop: () => {
      stopped = true
    },
    resume: () => {
      stopped = false
      threads.settleLogical(transport.pid)
    },
  }
}
