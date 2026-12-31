/// <reference lib="webworker" />
/** A Worker of the prototype whose programs have terminals. */
import { addedTo } from "../../packages/waffle/kernel/core-install.ts"
import { newSeat } from "../../packages/waffle/kernel/abi/placement.ts"
import { AT_CWD, Callers } from "../../packages/waffle/tests/kernel/callers.ts"
import { theirFacts } from "../../packages/waffle/tests/kernel/core/page-facts.ts"
import { LINKS } from "./file-checks.ts"
import { comparisonKernel, endProcess, programTask } from "../../packages/waffle/tests/kernel/processes.ts"
import { ops, running } from "../combined/worker.ts"
import type { ExitStatus } from "../combined/driver.ts"
import { gatewayThrough, type Held } from "./held.ts"
import { openSession, type Session, type SessionPlan } from "./session.ts"
import type { WorkerKernel } from "../../packages/waffle/kernel/worker/task/binding.ts"
import { auditFeatures } from "../../packages/waffle/tests/kernel/audit/features.ts"

/** With the core in Rust, a session opens its terminal through the calls of the core. */
const comparedTerminals = (kernel: WorkerKernel) =>
  kernel.core ? undefined : addedTo(comparisonKernel(kernel)).terminals
const sessions = new Map<number, Session>()
function withProgram<T>(run: (by: Callers, task: ReturnType<typeof programTask>) => T): T {
  const { host: { calls }, kernel, files } = running()
  const task = programTask(kernel)
  try {
    return run(new Callers({ calls, kernel, files, tasks: [task], seat: newSeat(task) }), task)
  } finally {
    endProcess(kernel, task.slot, 0)
  }
}
Object.assign(ops, {
  makeLinks(): void {
    withProgram((by, task) => {
      for (const { path, target } of LINKS) {
        const errno = by.symlink(task, target, AT_CWD, path)
        if (errno !== 0) throw new Error(`symlink ${path}: ${errno}`)
      }
    })
  },
  programFacts(path: string, follow: boolean): string {
    return withProgram((by, task) => {
      const seen = by.stat(task, AT_CWD, path, follow)
      return typeof seen === "number" ? `errno ${-seen}` : theirFacts(seen)
    })
  },
  async openSession(plan: SessionPlan): Promise<{ terminal: number; pid: number }> {
    const { host, kernel } = running()
    const session = await openSession(host, comparedTerminals(kernel), plan)
    sessions.set(session.pid, session)
    return { terminal: session.terminal, pid: session.pid }
  },
  async endOf(pid: number): Promise<ExitStatus> {
    return sessions.get(pid)!.ended
  },
  holdOutside: (held: Held): Promise<number> => gatewayThrough(comparisonKernel(running().kernel), held),
  async terminalAudit(): Promise<string[]> {
    const { kernel } = running()
    // As in auditNow, settle an interrupted update without committing a new one.
    kernel.take()
    try {
      return auditFeatures(kernel)
    } finally {
      kernel.mutex.drop()
    }
  },
})
