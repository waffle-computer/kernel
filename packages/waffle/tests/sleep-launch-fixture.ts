import type { WorkerLaunchOptions } from "../browser/process-broker/contracts.js"
import {
  SleepComponent,
  type SleepComponentModule,
} from "../browser/process-broker/sleep/component.js"
import { MainLaunchPlan } from "../browser/process-broker/sleep/plan.js"
import { ThreadParkManager } from "../browser/process-broker/threads/park.js"
import { SharedMemoryHost } from "../browser/process-broker/threads/shared-memory.js"
import { WorkerAdmissions } from "../browser/process-broker/worker-plan.js"
import { RuntimeService, serviceWorkerSource } from "../browser/worker/source.js"
import { bytes, declareSharedMemoryPlatform, SharedMemoryLedger } from "../memory/reservations.js"
import type { SleepControlMessage } from "../proc/owner/service-messages.js"
import type { ProcessContext } from "../proc/types.js"
import { createWorkerProcessTransport } from "../proc/worker-client.js"
import { launchRoom, preview1Launch } from "../programs/preview1.js"
import { participant } from "./sleep-broker-fixture.js"

const BUDGET = bytes(512 * 1024 ** 2)
const platform = declareSharedMemoryPlatform({
  kind: "bounded",
  budgetBytes: BUDGET,
  counts: { fixedBuffer: true, sharedMemory: true, privateMemory: false },
})

export const loadPageCode = (): Promise<SleepComponentModule> =>
  import("../browser/process-broker/sleep/page.js")

/** The page's launch plan with its real gate, whose code arrives as `load` says. */
export function launchFixture(load = loadPageCode) {
  const reservations = new SharedMemoryLedger(platform).openRuntime(platform)
  const host = new SharedMemoryHost(
    reservations,
    (error) => {
      throw error
    },
    { set: setTimeout, clear: clearTimeout },
  )
  const parks = new ThreadParkManager(reservations, () => true)
  const admissions = new WorkerAdmissions(host, parks, () => reservations.sizing.groupShape())
  const page = { private: true, loads: 0 }
  const sent: SleepControlMessage[] = []
  const sleepHost = {
    admissions,
    children: new Map(),
    privateProcesses: () => page.private,
    send: (message: SleepControlMessage) => sent.push(message),
  }
  const sleep = new SleepComponent(
    () => sleepHost as never,
    () => {
      page.loads++
      return load()
    },
  )
  const plan = new MainLaunchPlan(
    { processesPrivate: () => page.private } as never,
    admissions,
    new Map(),
    { needsLane: () => false } as never,
    { planCompanion: () => undefined } as never,
    sleep,
  )
  const transport = createWorkerProcessTransport({ capacity: 2 })
  const revokers = new Set<() => void>()

  function launch(module = participant, extra: Partial<WorkerLaunchOptions> = {}) {
    const context = {
      module,
      interruptible: true,
      request: { executable: "/bin/shell" },
      registerRevocation(hook: () => void) {
        revokers.add(hook)
        return () => revokers.delete(hook)
      },
    } as unknown as ProcessContext
    plan.beforeLaunch(transport, context, {
      worker: serviceWorkerSource(RuntimeService.Preview1, undefined),
      [preview1Launch]: true,
      request: { module, interruptible: true, args: [], env: {} },
      ...extra,
    })
  }

  /** The room of a launch that had to go through the gate. */
  function room() {
    try {
      launch()
    } catch (error) {
      return launchRoom.get(error as object)!.settled
    }
    throw new Error("Expected the launch to need a reservation")
  }

  /** The process dies. Its launch is told through the hooks it registered. */
  function die() {
    for (const revoke of revokers) revoke()
  }

  const fill = () => reservations.reserveBuffers([{ kind: "fixed-buffer", length: BUDGET }])
  const reserved = () => reservations.snapshot().reservedBytes
  return {
    admissions,
    sleep,
    plan,
    sent,
    transport,
    page,
    launch,
    room,
    revokers,
    die,
    fill,
    reserved,
  }
}
