import { SignalDispatch } from "../../browser/process-broker/signal-dispatch.js"
import type { OwnerSignalResult } from "../../browser/process-broker/process-owner.js"
import { ExecutableRegistry } from "../../proc/registry.js"
import { ProcessSupervisor } from "../../proc/supervisor.js"
import { ProcessTable } from "../../proc/table.js"
import { type WorkerProcessTransport, workerProcessState } from "../../proc/worker-client.js"

/** Hold publication and inject failures through the broker's normal owner and host contracts. */
export function signalResults(root: WorkerProcessTransport) {
  const roots = new Map([[root.pid, root]])
  const job = workerProcessState(root).job
  const supervisor = new ProcessSupervisor({
    registry: new ExecutableRegistry(),
    launch() {
      throw new Error("unexpected launch")
    },
  })
  const failures: unknown[] = []
  const attempted: number[] = []
  const wakes: [number, string][] = []
  const observations: number[] = []
  const hooks = {
    held: false,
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
    kill: () => {
      throw new Error("unexpected direct delivery")
    },
    observeSignal: (pid: number) => {
      observations.push(pid)
    },
  }
  const dispatch = new SignalDispatch(
    { table: new ProcessTable() },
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
