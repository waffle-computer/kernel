import { createWiredSupervisor } from "../support/owned-supervisor.js"
import { SignalDispatch } from "../../browser/process-broker/signal-dispatch.js"
import type { OwnerSignalResult } from "../../browser/process-broker/process-owner.js"
import { ExecutableRegistry } from "../../proc/registry.js"
import { type WorkerProcessTransport, workerProcessState } from "../../proc/worker-client.js"

/** Hold publication and inject failures through the broker's normal owner and host contracts. */
export function signalResults(root: WorkerProcessTransport) {
  const roots = new Map([[root.pid, root]])
  const job = workerProcessState(root).job
  const failures: unknown[] = []
  const supervisor = createWiredSupervisor({
    onError: (error) => failures.push(error),
    registry: new ExecutableRegistry(),
    launch() {
      throw new Error("unexpected launch")
    },
  }).supervisor
  const attempted: number[] = []
  const wakes: [number, string][] = []
  const observations: number[] = []
  const hooks = {
    held: false,
    holds: 0,
    suspended: false,
    publish: async (_pid: number): Promise<OwnerSignalResult> => ({
      found: true,
      delivered: true,
      pids: [root.pid],
      fatalPids: [],
    }),
    revoke: (_pid: number): void => {},
    wake: (_pid: number): void => {},
    report: (_error: unknown): void => {},
  }
  const observer = {
    get: (pid: number) => supervisor.get(pid),
    kill: (pid: number, signal: number) => {
      if (roots.has(pid)) throw new Error("unexpected direct delivery to a managed root")
      supervisor.kill(pid, signal)
    },
    observeSignal: (pid: number, signal: number, onFailure?: (error: unknown) => void) => {
      observations.push(pid)
      supervisor.observeSignal(pid, signal, onFailure)
    },
  }
  const dispatch = new SignalDispatch(
    { table: supervisor.table },
    {
      entries: () => roots.entries(),
      transports: () => roots.values(),
      transportFor: (pid) => roots.get(pid),
      reservations: () => new Map<never, never>().values(),
      reserved: () => undefined,
    },
    {
      signalPid: (pid) => hooks.publish(pid),
      signalJob: (pid) => hooks.publish(pid),
      rootKey: (pid) => roots.get(pid)?.pid,
      fault: () => undefined,
    },
    {
      ready: async () => observer,
      supervisor: () => observer,
      suspended: () => hooks.suspended,
      holdJobObservation: () => {
        hooks.holds++
        hooks.held = true
        return () => {
          hooks.held = false
        }
      },
      revoke: (pid) => {
        attempted.push(pid)
        hooks.revoke(pid)
      },
      wakeSignalWait: (pid, id) => {
        wakes.push([pid, id])
        hooks.wake(pid)
      },
      report: (error) => {
        failures.push(error)
        hooks.report(error)
      },
      wake() {},
      pumpAndWatch() {},
    },
  )
  return {
    dispatch,
    job,
    roots,
    hooks,
    failures,
    attempted,
    wakes,
    observations,
    supervisor,
    dispose() {
      dispatch.clear()
      supervisor.dispose()
    },
  }
}
