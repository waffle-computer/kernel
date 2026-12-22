import { claimBootstrap } from "../../core/control/bootstrap-claim.js"
import type { SharedControlAllocator } from "../../memory/control.js"
import { observeWorkerWrites, rethrowStackExhaustion } from "../../proc/intrinsics.js"
import type { GuestOperationBinding, ObservedPreview1Bootstrap } from "../operations/protocol.js"
import {
  RestoreKind,
  type HostProgramExecutor,
  type RuntimeWorkerHost,
  type RuntimeWorkerRequest,
  type SleepRestoreSource,
  type WorkerBootstrapLoads,
  type WorkerExecutor,
} from "./contracts.js"
import { captureWorkerHost } from "./host-hooks.js"
import { preview1BootstrapExecutor } from "./preview1.js"
import { captureWorkerLaunch, type WorkerDevices } from "./process-bindings.js"
import { leaveExecWorkerIdle, leaveWorkerIdle } from "./thread-end.js"
import type { HiddenWake } from "./sleep/wake.js"

type ImageBootstrap = <R extends RuntimeWorkerRequest>(
  req: R,
  executor: WorkerExecutor<R> | HostProgramExecutor<R>,
  host: RuntimeWorkerHost,
  hooks: ReturnType<typeof captureWorkerHost>,
  allocateShared: SharedControlAllocator,
  operations: GuestOperationBinding | undefined,
  loads: WorkerBootstrapLoads,
  devices: WorkerDevices,
  wake: HiddenWake | undefined,
) => Promise<number | undefined>

/**
 * Without this code the Worker fails as a whole, which the page answers with another wake. The
 * entry has started its lifetime handshake by then, so the page can prove that this one ended.
 */
async function hiddenWake(source: SleepRestoreSource): Promise<HiddenWake> {
  const { HiddenWake } = await import("./sleep/worker-sleep.js")
  return new HiddenWake(source)
}

/** Claim one image and scope the shared allocator to its entire bootstrap, including failures
 * before the process bindings exist. Only thread and exec retirement may reuse this realm. */
async function runImage<R extends RuntimeWorkerRequest>(
  bootstrapAllocated: ImageBootstrap,
  req: R,
  executor: WorkerExecutor<R> | HostProgramExecutor<R>,
  host: RuntimeWorkerHost,
  operations?: GuestOperationBinding,
  loads: WorkerBootstrapLoads = {},
): Promise<void> {
  // A Worker the broker already retired is being terminated: it must not report or enter.
  if (!claimBootstrap(req.runtimeProcess)) return
  const source = req.continuation?.restore
  const wake = source?.kind === RestoreKind.SLEEP ? await hiddenWake(source) : undefined
  let launch: ReturnType<typeof captureWorkerLaunch<R>> | undefined
  let unwoundExecGeneration: number | undefined
  try {
    launch = captureWorkerLaunch(req, host)
    unwoundExecGeneration = await bootstrapAllocated(
      launch.request,
      executor,
      host,
      launch.hooks,
      launch.allocateShared,
      operations,
      loads,
      launch.devices,
      wake,
    )
  } catch (error) {
    if (!wake?.hidden) throw error
    wake.failed(error, (launch?.hooks ?? captureWorkerHost(host)).postToHost)
    rethrowStackExhaustion(error)
    return
  } finally {
    if (req.copyControl) observeWorkerWrites(undefined)
    launch?.restoreAllocator()
    launch?.devices.closeUnbound()
  }
  if (req.threadEntry) await leaveWorkerIdle(req.threadEntry.launch, host, launch.hooks)
  else if (unwoundExecGeneration !== undefined) {
    await leaveExecWorkerIdle(unwoundExecGeneration, host, launch.hooks)
  }
}

export function workerEntrypoints(bootstrapAllocated: ImageBootstrap) {
  /** Instantiate one process using explicit capabilities; never creates a page runtime. */
  function bootstrap<R extends RuntimeWorkerRequest>(
    req: R,
    executor: WorkerExecutor<R> | HostProgramExecutor<R>,
    host: RuntimeWorkerHost = globalThis as unknown as RuntimeWorkerHost,
    loads: WorkerBootstrapLoads = {},
  ): Promise<void> {
    return runImage(bootstrapAllocated, req, executor, host, undefined, loads)
  }

  async function bootstrapPreview1(request: RuntimeWorkerRequest): Promise<void> {
    return bootstrap(request, await preview1BootstrapExecutor(request))
  }

  /** Internal entry point for the broker envelope. Executor requests never contain the binding. */
  async function bootstrapObservedPreview1(envelope: ObservedPreview1Bootstrap): Promise<void> {
    return runImage(
      bootstrapAllocated,
      envelope[0],
      await preview1BootstrapExecutor(envelope[0]),
      globalThis as unknown as RuntimeWorkerHost,
      envelope[1],
    )
  }

  return { bootstrap, bootstrapPreview1, bootstrapObservedPreview1 }
}
