/** A page beside a real Worker, in one thread: it starts commands and hears how they end. */
import { makeTask } from "../../../kernel/worker/task/task.ts"
import { Pending, type Supplier } from "../../../kernel/late/pending.ts"
import { fillOnPage } from "../../../kernel/page/own/fill-on-page.ts"
import { LastCalls } from "../../../kernel/page/own/last-calls.ts"
import { PageFiles } from "../../../kernel/page/page-files.ts"
import { createHost, startFor } from "../processes.ts"
import type { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { packStart, type StartRequest } from "../../../kernel/worker/start-request.ts"
import { Kernel, type PageInRust } from "../core.ts"
import { NONE, P, PAGE_OWNER, Signal, USER } from "../../../kernel/tables/layout.ts"
import { pageCore } from "../page/api/memory.ts"
import { childNews, signalFrom } from "../worker/children.ts"
import { sceneOf } from "../scene.ts"

export interface Page {
  readonly host: SuspendHost
  readonly pageCore: PageInRust | undefined
  readonly kernel: Kernel
  /** The row of the page among the processes. */
  readonly self: number
  /** `isFirst`: as process number 1 of a system. */
  start(path: string, more?: Partial<StartRequest>, isFirst?: boolean): number
  /** The page sends a program a signal. */
  kill(pid: number, signal?: Signal): void
  /** The status of the next program that is over. */
  ended(): Promise<readonly [pid: number, status: number]>
}

export async function pageOn(host: SuspendHost): Promise<Page> {
  const { memory, at } = host.kernel
  const kernel = new Kernel(memory, at, PAGE_OWNER)
  // This synchronous test host can wait for the lane Worker that shares its tables.
  const core = pageCore(kernel, host.core?.modules)
  const self = createHost(kernel, PAGE_OWNER)
  const { by } = await sceneOf(host)
  const task = makeTask(self, kernel.proc(self, P.Pid))
  if (by.chdir(task, "/") !== 0) throw new Error("the page could not enter /")
  const collect = childNews(kernel, self)
  const usual = {
    env: {},
    cwd: "/",
    uid: USER,
    gid: USER,
    descriptors: [NONE, NONE, NONE],
  } as const
  return {
    host,
    pageCore: core,
    kernel,
    self,
    start: (path, more = {}, isFirst = false) =>
      startFor(kernel, self, packStart({ path, argv: [path], ...usual, ...more }), isFirst),
    kill: (pid, signal = Signal.KILL) => signalFrom(kernel, self, pid, signal),
    ended: async () => {
      for (;;) {
        const result = collect()
        if (result[0] !== 0) return result
        await Bun.sleep(1)
      }
    },
  }
}

/** A page holds the file while its bytes arrive and answers through the same core as its Workers. */
export function loading(
  { host, kernel, pageCore }: Page,
  contents: NonNullable<Supplier["contents"]>,
) {
  const files = new PageFiles(kernel.memory, kernel.at, new LastCalls(0), pageCore?.files)
  const fill = fillOnPage(files)
  const pending = new Pending(kernel, files, { contents }, fill, pageCore?.questions)
  host.files.questions.tell = (question) => pending.ask(question)
  return fill
}
