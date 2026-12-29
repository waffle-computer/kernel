/// <reference lib="webworker" />
/** A Worker of the prototype whose programs have terminals. */
import { addedTo } from "../../packages/waffle/kernel/core-install.ts"
import { newSeat } from "../../packages/waffle/kernel/abi/placement.ts"
import { AT_CWD, Callers } from "../../packages/waffle/tests/kernel/callers.ts"
import { theirFacts } from "../../packages/waffle/tests/kernel/core/page-facts.ts"
import { endProcess, programTask } from "../../packages/waffle/tests/kernel/processes.ts"
import { ops, running } from "../combined/worker.ts"
import type { SuspendHost } from "../combined/suspend-host.ts"
import type { ExitStatus } from "../combined/driver.ts"
import { gatewayThrough, type Held } from "./held.ts"
import { openSession, type Session, type SessionPlan } from "./session.ts"
import { auditFeatures } from "../../packages/waffle/tests/kernel/audit/features.ts"

const sessions = new Map<number, Session>()
Object.assign(ops, {
  programFacts(path: string, follow: boolean): string {
    const { host: { calls }, kernel, files } = running()
    const task = programTask(kernel)
    try {
      const by = new Callers({ calls, kernel, files, tasks: [task], seat: newSeat(task) })
      const seen = by.stat(task, AT_CWD, path, follow)
      return typeof seen === "number" ? `errno ${-seen}` : theirFacts(seen)
    } finally {
      endProcess(kernel, task.slot, 0)
    }
  },
  async openSession(plan: SessionPlan): Promise<{ terminal: number; pid: number }> {
    const { host, kernel } = running()
    const session = await openSession(host as SuspendHost, addedTo(kernel).terminals, plan)
    sessions.set(session.pid, session)
    return { terminal: session.terminal, pid: session.pid }
  },
  async endOf(pid: number): Promise<ExitStatus> {
    return sessions.get(pid)!.ended
  },
  holdOutside: (held: Held): Promise<number> => gatewayThrough(running().kernel, held),
  async terminalAudit(): Promise<string[]> {
    const { kernel } = running()
    return kernel.update(() => auditFeatures(kernel))
  },
})
