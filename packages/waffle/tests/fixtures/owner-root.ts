import type { KernelLaneStep } from "../../proc/owner/kernel-lane.js"
import { bootEpochNs } from "../../core/control/boot-clock.js"
import { PARK_LANE_BYTES } from "../../core/control/park-lane.js"
import { controlLoad } from "../../proc/control.js"
import { directoryState } from "../../proc/directory.js"
import {
  allocateOwnerRequestArea,
  OWNER_DOORBELL_BYTES,
  OwnerRequestLane,
} from "../../proc/owner/lane.js"
import { OwnerControlType } from "../../proc/owner/message-types.js"
import {
  ProcessOwnerService,
  type OwnerPage,
  type OwnerPageMessage,
} from "../../proc/owner/service.js"
import type { OwnerSpawnStep } from "../../proc/owner/spawn.js"
import { PipePublicationRegistry } from "../../proc/pipe/registry.js"
import {
  createWorkerProcessTransport,
  type WorkerProcessTransport,
} from "../../proc/worker-client.js"
import type { CallerContext } from "../../vfs/types.js"

const DEFAULT_CAPACITY = 8

interface RootOptions {
  readonly key: number
  readonly contextKey: number
  /** The page acknowledges each fatal signal notice before the owner answers its requester. */
  readonly acknowledgeSignals?: boolean
  /** The PID that reaps orphans in a booted system. */
  readonly reaperPid?: number
  /** Process rows in the directory; 8 unless given. */
  readonly capacity?: number
}

/**
 * An owner service with its doorbell and a session leader's root, recording every page message it
 * posts. `cleanup` receives the service's stop.
 */
export function mountOwnerRoot(
  root: RootOptions,
  cleanup: (() => void)[],
  page: Omit<OwnerPage, "postMessage"> = {},
  barrier?: (step: OwnerSpawnStep) => Promise<void> | void,
  kernelBarrier?: (step: KernelLaneStep) => Promise<void> | void,
) {
  const doorbell = new SharedArrayBuffer(OWNER_DOORBELL_BYTES)
  const pages: OwnerPageMessage[] = []
  const vfsAllocator = new SharedArrayBuffer(8)
  const service = new ProcessOwnerService(
    {
      ...page,
      postMessage: (message) => pages.push(message),
    },
    barrier,
    kernelBarrier,
  )
  cleanup.push(() => service.stop())
  service.handle({ type: OwnerControlType.DOORBELL, doorbell, bootEpochNs: bootEpochNs() })
  const attach = (options: RootOptions, identity?: SharedArrayBuffer) =>
    attachRoot(service, doorbell, vfsAllocator, options, identity)
  const first = attach(root)
  return {
    doorbell,
    pages,
    service,
    vfsAllocator,
    ...first,
    anotherRoot: (options: RootOptions) => attach(options, first.leader.identity),
  }
}

/** Roots share the owner's PID allocator and doorbell, but have independent directories. */
function attachRoot(
  service: ProcessOwnerService,
  doorbell: SharedArrayBuffer,
  vfsAllocator: SharedArrayBuffer,
  root: RootOptions,
  identity?: SharedArrayBuffer,
) {
  const leader = createWorkerProcessTransport({
    identity,
    capacity: root.capacity ?? DEFAULT_CAPACITY,
    reaperPid: root.reaperPid,
  })
  const pipes = new PipePublicationRegistry()
  pipes.registerProcess(leader.pid)
  service.handle({
    type: OwnerControlType.ROOT,
    key: root.key,
    directory: leader.directory,
    slot: leader.slot,
    pid: leader.pid,
    contextKey: root.contextKey,
    identity: leader.identity,
    pipeRegistry: pipes.handle(),
    vfsAllocator,
    ...(root.acknowledgeSignals ? { acknowledgeSignals: true } : {}),
  })
  /** Register `process`'s launched main image as `key` and return the image's request lane. */
  const register = (
    key: number,
    process: WorkerProcessTransport,
    caller: CallerContext,
    parkLane = new SharedArrayBuffer(PARK_LANE_BYTES),
  ) => {
    const area = allocateOwnerRequestArea()
    service.handle({
      type: OwnerControlType.IMAGE,
      key,
      root: root.key,
      directory: process.directory,
      slot: process.slot,
      pid: process.pid,
      generation: controlLoad(directoryState(process).imageAdmission, 0),
      contextKey: caller.contextKey,
      caller,
      lane: area.lane,
      body: area.body,
      parkLane,
    })
    return new OwnerRequestLane(area, doorbell)
  }
  return { leader, pipes, register }
}
