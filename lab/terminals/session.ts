/** Starts a program as the first of a new session on a new terminal. The page types at it and draws it. */
import type { Terminals } from "../../packages/waffle/kernel/core.ts"
import { Driver, type ExitStatus, type Runner } from "../combined/driver.ts"

export interface SessionPlan {
  readonly argv: readonly string[]
  readonly env: Readonly<Record<string, string>>
  readonly cwd?: string
  readonly rows: number
  readonly columns: number
  /** Who takes its connections to other computers. */
  readonly gateway?: number
  /** Whom it runs as, in the group with the same number. `USER` when nobody says. */
  readonly user?: number
}
export interface Session {
  readonly terminal: number
  readonly pid: number
  readonly ended: Promise<ExitStatus>
}

export async function openSession(
  runner: Runner,
  terminals: Terminals | undefined,
  plan: SessionPlan,
): Promise<Session> {
  const driver = new Driver(runner, plan.user)
  try {
    await driver.settle()
    const { terminal, fd, tables } = driver.terminal(plan.rows, plan.columns, terminals)
    try {
      const pid = driver.start({ cwd: "/work", ...plan }, [fd, fd, fd], terminal)
      // The lab page takes the master. The parent keeps only its root while it waits.
      return { terminal, pid, ended: driver.collect(pid).finally(() => driver.end()) }
    } catch (error) {
      tables.askEnd(terminal)
      throw error
    }
  } catch (error) {
    driver.end()
    throw error
  }
}
