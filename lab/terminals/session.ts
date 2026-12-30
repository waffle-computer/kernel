/** Starts a program as the first of a new session on a new terminal. The page types at it and draws it. */
import { makeTask, type Task } from "../../packages/waffle/kernel/worker/task/task.ts"
import { createHost, setProcessWord } from "../../packages/waffle/tests/kernel/processes.ts"
import { Access, FD_PREOPEN, FILE_ACCESS, P, USER } from "../../packages/waffle/kernel/tables/layout.ts"
import type { Kernel, RustCore, Terminals } from "../../packages/waffle/kernel/core.ts"
import { Master } from "../../packages/waffle/kernel/tables/terminal.ts"
import { ROOT_INO } from "../../packages/waffle/kernel/tables/files.ts"
import { WaitFor } from "../../packages/waffle/kernel/tables/process.ts"
import type { ExitStatus, Runner } from "../combined/driver.ts"
import { block, environment } from "../combined/host.ts"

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

const READ_AND_WRITE = (Access.Read | Access.Write) << FILE_ACCESS
/** Its group is a new one, and it has the signals of its parent. */
const LEADER = { beginsSession: true, group: undefined, mask: undefined, defaults: 0 }
/** What the core in Rust doesn't make is made in TypeScript. */
const coreOf = (kernel: Kernel): RustCore | undefined => kernel.core as RustCore | undefined
/** Root has it, whoever runs there. */
function newTerminal(kernel: Kernel, terminals: Terminals, rows: number, columns: number): number {
  const core = coreOf(kernel)
  if (core) return core.makeTerminal(rows, columns, 0)
  return kernel.update(() => terminals.create(Master.PAGE, rows, columns))
}
/** The first descriptor of a leader, whose terminal it becomes. */
function openFirst(kernel: Kernel, terminals: Terminals, slot: number, terminal: number): number {
  const core = coreOf(kernel)
  if (core) return core.openSide(slot, terminal, 0)
  return kernel.update(() => terminals.open(slot, terminal, READ_AND_WRITE, 0, true))
}

export async function openSession(runner: Runner, terminals: Terminals, { argv, env, cwd = "/work", rows, columns, gateway = 0, user = USER }: SessionPlan): Promise<Session> {
  const { calls } = runner
  const { kernel, files } = calls
  const terminal = newTerminal(kernel, terminals, rows, columns)
  if (terminal < 0) throw new Error(`no terminal: ${terminal}`)
  // It only waits for the first program, as `init` does for a login shell.
  const slot = createHost(kernel, kernel.worker, user, user)
  const me = makeTask(slot, kernel.proc(slot, P.Pid))
  me.outside = true
  setProcessWord(kernel, slot, P.Gateway, gateway)
  const failed = await files.patient(() => calls.enter(slot, ROOT_INO, cwd))
  const child = failed < 0 ? failed : kernel.spawnChild(slot, LEADER)
  if (child < 0) throw new Error(`no process: ${child}`)
  const first = openFirst(kernel, terminals, child, terminal)
  if (first !== 0) throw new Error(`no descriptor for its terminal: ${first}`)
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
