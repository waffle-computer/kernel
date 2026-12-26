/// <reference lib="webworker" />
/** A Worker of the prototype whose programs have terminals. */
import { auditAdded } from "../../packages/waffle/kernel/core-ts/terminals/install.ts"
import { addedTo } from "../../packages/waffle/kernel/core-install.ts"
import { ops, running } from "../combined/worker.ts"
import type { SuspendHost } from "../combined/suspend-host.ts"
import type { ExitStatus } from "../combined/driver.ts"
import { gatewayThrough, type Held } from "./held.ts"
import { openSession, type Session, type SessionPlan } from "./session.ts"

const sessions = new Map<number, Session>()
Object.assign(ops, {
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
    return kernel.update(() => auditAdded(kernel))
  },
})
