import { claimBootstrap } from "../../core/control/bootstrap-claim.js"
import { startWorkerLifetime } from "../../core/worker-exit-lock.js"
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
 * A waking Worker names itself before it claims its image. So the page, which can cancel a wake at
 * any moment, always finds one that can never run or one whose end it can prove.
 */
async function requireName(named: Promise<boolean> | undefined): Promise<void> {
  if (named && !(await named)) throw new Error("A waking Worker could not name itself")
}

/** Without this code the Worker fails as a whole, which the page answers with another wake. */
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
  const named = loads.named ?? startWorkerLifetime(req.lifetime, captureWorkerHost(host).postToHost)
  const source = req.continuation?.restore
  const waking = source?.kind === RestoreKind.SLEEP
  if (waking) await requireName(named)
  // A Worker the broker already retired is being terminated: it must not report or enter.
  if (!claimBootstrap(req.runtimeProcess)) return
  const wake = waking ? await hiddenWake(source) : undefined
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
      { ...loads, named },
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

  async function bootstrapPreview1(
    request: RuntimeWorkerRequest,
    named?: Promise<boolean>,
  ): Promise<void> {
    return bootstrap(request, await preview1BootstrapExecutor(request), undefined, { named })
  }

  /** Internal entry point for the broker envelope. Executor requests never contain the binding. */
  async function bootstrapObservedPreview1(
    envelope: ObservedPreview1Bootstrap,
    named?: Promise<boolean>,
  ): Promise<void> {
    return runImage(
      bootstrapAllocated,
      envelope[0],
      await preview1BootstrapExecutor(envelope[0]),
      globalThis as unknown as RuntimeWorkerHost,
      envelope[1],
      { named },
    )
  }

  return { bootstrap, bootstrapPreview1, bootstrapObservedPreview1 }
}
