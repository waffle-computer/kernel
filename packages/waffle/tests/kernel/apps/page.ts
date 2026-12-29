/** A page beside a real Worker, in one thread: it starts commands and hears how they end. */
import { createHost, startFor } from "../processes.ts"
import type { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { packStart, type StartRequest } from "../../../kernel/worker/start-request.ts"
import { type Kernel, NONE, P, PAGE_OWNER, Signal, Task, WaitFor } from "../core.ts"
import { besideHost, sceneOf } from "../scene.ts"

const USER = 1000

export interface Page {
  readonly host: SuspendHost
  readonly kernel: Kernel
  /** The row of the page among the processes. */
  readonly self: number
  start(path: string, more?: Partial<StartRequest>): number
  /** The page sends a program a signal. */
  kill(pid: number, signal?: Signal): void
  /** The status of the next program that is over. */
  ended(): Promise<readonly [pid: number, status: number]>
}

export async function pageOn(host: SuspendHost): Promise<Page> {
  const { kernel } = await besideHost(host, PAGE_OWNER)
  const self = createHost(kernel, PAGE_OWNER)
  const { by } = await sceneOf(host)
  by.chdir(new Task(self, kernel.proc(self, P.Pid)), "/")
  const status = new Int32Array(2)
  const usual = {
    env: {},
    cwd: "/",
    uid: USER,
    gid: USER,
    descriptors: [NONE, NONE, NONE],
  } as const
  return {
    host,
    kernel,
    self,
    start: (path, more = {}) =>
      startFor(kernel, self, packStart({ path, argv: [path], ...usual, ...more })),
    kill: (pid, signal = Signal.KILL) => void kernel.kill(pid, signal, self),
    ended: async () => {
      while (kernel.wait(self, WaitFor.Any, 0, true, status) !== 0 || status[0] === 0)
        await Bun.sleep(1)
      return [status[0]!, status[1]!]
    },
  }
}
