/** Starts a program as the first of a new session on a new terminal. The page types at it and draws it. */
import { ROOT_INO } from "../../packages/waffle/kernel/core-ts/files/src/store.ts"
import { type ExitStatus, type Runner } from "../combined/driver.ts"
import { block, environment } from "../combined/host.ts"
import { WaitFor } from "../../packages/waffle/kernel/core-ts/combined/kernel/kernel.ts"
import { Access, FD_PREOPEN, FILE_ACCESS, P, USER } from "../../packages/waffle/kernel/core-ts/combined/kernel/layout.ts"
import { Task } from "../../packages/waffle/kernel/core-ts/combined/task.ts"
import { Master, type Terminals } from "../../packages/waffle/kernel/core-ts/terminals/kernel/tty.ts"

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

export async function openSession(runner: Runner, terminals: Terminals, { argv, env, cwd = "/work", rows, columns, gateway = 0, user = USER }: SessionPlan): Promise<Session> {
  const { calls } = runner
  const { kernel, files } = calls
  const terminal = kernel.update(() => terminals.create(Master.PAGE, rows, columns))
  if (terminal < 0) throw new Error(`no terminal: ${terminal}`)
  // It only waits for the first program, as `init` does for a login shell.
  const slot = kernel.createHost(kernel.worker)
  const me = new Task(slot, kernel.proc(slot, P.Pid))
  me.outside = true
  kernel.setProc(slot, P.Gateway, gateway)
  kernel.setProc(slot, P.Uid, user)
  kernel.setProc(slot, P.Gid, user)
  const failed = await files.patient(() => calls.enter(slot, ROOT_INO, cwd))
  const child = failed < 0 ? failed : kernel.fork(slot)
  if (child < 0) throw new Error(`no process: ${child}`)
  kernel.setsid(child)
  kernel.update(() => terminals.open(child, terminal, (Access.Read | Access.Write) << FILE_ACCESS, 0, true))
  for (const fd of [1, 2]) kernel.dup(child, 0, fd, true, false)
  calls.openIn({ home: child }, ROOT_INO, "/", true, 0, Access.Read, 0, 0, FD_PREOPEN)
  const pid = kernel.proc(child, P.Pid)
  await runner.startFirst(child, argv[0]!, block(argv), block(environment(env)))
  return { terminal, pid, ended: untilEnd(runner, me, pid) }
}
async function untilEnd(runner: Runner, me: Task, pid: number): Promise<ExitStatus> {
  const { kernel } = runner.calls
  const out = new Int32Array(2)
  while (kernel.wait(me.slot, WaitFor.Pid, pid, true, out) !== 0) await runner.wait(me)
  kernel.end(me.slot, 0)
  const status = out[1]!
  return { code: (status >> 8) & 0xff, signal: status & 0x7f }
}
