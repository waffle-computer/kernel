/** The new kernel in a page. */
import type { ExitStatus, Result } from "../worker/driver.ts"
import { current, ops } from "../../../../../lab/combined/page.ts"
import { CASES, runCases } from "../../../../../lab/terminals/cases.ts"
import { place, screens } from "../../../../../lab/terminals/page.ts"
import type { Terminal } from "../../programs/case.ts"
import { expose, THREADS } from "./in-page.ts"
import {
  beginWith,
  COLUMNS,
  ENV,
  HUNG,
  inTime,
  launchOf,
  type Machine,
  type Ran,
  ROWS,
  type Run,
  SIGNALLED,
  type TextFiles,
} from "./machine.ts"
import { fetchedPrograms } from "./programs.ts"
import { pythonModules } from "./python.ts"
import { Talk } from "./talk.ts"
import { auditSystem } from "../audit/kernel.ts"
import { mountSharedMemory } from "./shared-memory.ts"

const statusOf = ({ code, signal }: ExitStatus): number => (signal ? SIGNALLED + signal : code)
/** What the kernel's Worker answers about a new terminal. */
interface Session {
  readonly terminal: number
  readonly pid: number
}
let volumes = 0

class NewMachine implements Machine {
  private hasPython = false
  async boot(): Promise<void> {
    await ops.boot!({ guests: [], volume: `cases${volumes++}` } as never)
    await mountSharedMemory(current().files)
    screens()
    if (this.hasPython) await this.addPython()
  }
  async addPython(): Promise<void> {
    this.hasPython = true
    for (const [path, bytes] of await pythonModules(await fetchedPrograms.python()))
      await this.put(path, bytes)
  }
  private async put(path: string, bytes: Uint8Array, mode?: number): Promise<void> {
    await current().call("put", [path, bytes, mode])
  }
  begin = (files: TextFiles): Promise<void> =>
    beginWith(
      (run) => this.run(run),
      (path, bytes, mode) => this.put(path, bytes, mode),
      files,
    )
  async run(run: Run): Promise<Ran> {
    const ended = await inTime(current().call<Result>("sh", ["", launchOf(run)]), run.limitMs)
    if (ended) return ended
    const where = await this.describe()
    await this.boot()
    return { out: "", err: `it did not end in ${run.limitMs} ms: ${where}`, status: HUNG }
  }
  async open(
    argv: readonly string[],
    env?: Readonly<Record<string, string>>,
    limitMs?: number,
  ): Promise<Terminal> {
    const plan = { argv, env: { ...ENV, ...env }, rows: ROWS, columns: COLUMNS }
    const { terminal, pid } = await current().call<Session>("openSession", [plan])
    const talk = new Talk(limitMs)
    talk.screen = screens().attach(terminal, talk.onOutput)
    talk.exit = current()
      .call<ExitStatus>("endOf", [pid])
      .then(statusOf, () => HUNG)
    return talk
  }
  async left(): Promise<readonly string[]> {
    const processes = await ops.processesLeft!()
    return processes === 0 ? [] : [`${processes} processes go on`]
  }
  audit = (): Promise<readonly string[]> => auditSystem(current())
  /** The runner looks at the browser's threads before anything is ended. */
  async describe(): Promise<string> {
    const where = String(await ops.whereabouts!())
    const threads = await fetch(THREADS).then((answer) => answer.text(), String)
    return `${where}\n${threads}`.trimEnd()
  }
  async dispose(): Promise<void> {}
}
expose(new NewMachine())
Object.assign(ops, {
  terminalCases: async (): Promise<readonly string[]> => Object.keys(CASES),
  /** Answers what went wrong. */
  async terminalCase(name: string): Promise<string | undefined> {
    const verdicts = await runCases(place, [name])
    return verdicts.find((verdict) => verdict.name === name)!.error
  },
})
