import { spyOn } from "bun:test"
import type { KernelSocketEndpoint } from "../../browser/net/endpoints.js"
import { readSharedSlot } from "../../vfs/kernel/slot-table.js"
import type { NetTestHarness, SocketWorkerRig } from "./n1-socket-harness.js"
import type { SocketWorkerCommandBody } from "./n1-socket-worker.js"

/** Caps a hang only: under each test's own cap, so a failure still disposes the harness. */
export const SOCKET_OBSERVED_CAP_MS = 10_000

/** Endpoint observers a blocked router op holds once it is parked. */
export const ParkObservers = {
  /** The op's own wait. */
  WAIT: 1,
  /** `MSG_WAITALL`: the tracker of the bytes seen so far, then the op's own wait. */
  WAITALL: 2,
} as const

const pendingParks = new Set<() => void>()

/** Rejects the waits a torn-down test left behind. Call it from `afterEach`. */
export function abortPendingParks(): void {
  for (const abort of Array.from(pendingParks)) abort()
}

/**
 * Starts a blocking call and returns it once the router has parked it on `ep`. It waits on real
 * timers and never reads the clock, so it also works under a faked `performance.now`.
 */
export async function sendAndWaitParked<Call extends { readonly done: Promise<unknown> }>(
  ep: Pick<KernelSocketEndpoint, "onStateChange">,
  observerCount: number,
  start: () => Call,
): Promise<Call> {
  const original = ep.onStateChange
  let seen = 0
  let settled = false
  const parked = Promise.withResolvers<void>()
  const spy = spyOn(ep, "onStateChange").mockImplementation((listener: () => void) => {
    const stop = original.call(ep, listener)
    seen += 1
    if (seen >= observerCount) finish()
    return stop
  })
  const finish = (error?: Error) => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    spy.mockRestore()
    pendingParks.delete(abort)
    if (error) parked.reject(error)
    else parked.resolve()
  }
  const abort = () => finish(new Error("test torn down while waiting to park"))
  pendingParks.add(abort)
  const timer = setTimeout(
    () =>
      finish(new Error(`timed out waiting for ${observerCount} endpoint observers (saw ${seen})`)),
    SOCKET_OBSERVED_CAP_MS,
  )
  let call: Call
  try {
    call = start()
  } catch (error) {
    finish()
    throw error
  }
  void call.done.then(
    (reply) =>
      finish(
        new Error(
          `operation completed before parking (saw ${seen}/${observerCount}): ${Bun.inspect(reply)}`,
        ),
      ),
    (error) => finish(error instanceof Error ? error : new Error(String(error))),
  )
  await parked.promise
  return call
}

/** The endpoint behind a socket Worker's WASI descriptor. Call it before the Worker blocks. */
export async function workerEndpoint(
  harness: NetTestHarness,
  worker: SocketWorkerRig,
  fd: number,
): Promise<KernelSocketEndpoint> {
  const { kernelFd } = await worker.call<{ kernelFd: number }>({ op: "kernelFdOf", fd })
  const slot = readSharedSlot(new Int32Array(worker.identity.slotTable!), kernelFd)
  const endpoint = slot && harness.sockets.get(slot.endpointId)
  if (!endpoint) throw new Error(`fd ${fd} has no socket endpoint`)
  return endpoint
}

/** Sends a blocking command to a socket Worker and returns once the router has parked it. */
export function parkWorkerCall<Reply>(
  worker: SocketWorkerRig,
  ep: KernelSocketEndpoint,
  command: SocketWorkerCommandBody,
): Promise<{ readonly done: Promise<Reply> }> {
  return sendAndWaitParked(ep, ParkObservers.WAIT, () => ({ done: worker.call<Reply>(command) }))
}
