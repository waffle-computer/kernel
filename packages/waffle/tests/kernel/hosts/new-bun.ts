/** The new kernel in Bun: its tables, its files and all programs in one thread. It has no disk. */
import { bootWith } from "../check.ts"
import { type ExitStatus, sh } from "../../../kernel/worker/driver.ts"
import { auditFiles, forceStop, Kernel, PAGE_OWNER, programsLeft } from "../core.ts"
import type { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { AsRoot } from "../../../kernel/page/own/as-root.ts"
import { addNameFiles } from "../../../kernel/page/own/name-files.ts"
import { auditAdded, terminalsOf } from "../../../kernel/core-ts/terminals/install.ts"
import { Screens } from "../../../../../lab/terminals/screen.ts"
import { openSession } from "../../../../../lab/terminals/session.ts"
import type { Terminal } from "../../programs/case.ts"
import {
  beginWith,
  COLUMNS,
  ENV,
  HUNG,
  inTime,
  launchOf,
  type Machine,
  type ProgramRow,
  type Ran,
  ROWS,
  type Run,
  SIGNALLED,
  type TextFiles,
} from "./machine.ts"
import type { Programs } from "./programs.ts"
import { pythonModules } from "./python.ts"
import { Talk } from "./talk.ts"

/** 32 MiB, because nothing can go to a disk. Python's modules take 15 of them, and a case has to have room beside them. */
const PAGES = 8192
/** The programs and Python take about 1,100, and a case makes 3,000 of its own. */
const FILE_ROWS = 8192
/** Every program looks many times in a second whether it has to end. */
const ENDING_MS = 5000
const LOOK_MS = 5

const statusOf = ({ code, signal }: ExitStatus): number => (signal ? SIGNALLED + signal : code)

export class NewInBun implements Machine {
  private host!: SuspendHost
  private screens!: Screens
  private hasPython = false
  /** Kernels from before whose programs did not end. They still take time from this thread. */
  private readonly unended: Kernel[] = []
  constructor(
    private readonly programs: Programs,
    private readonly fileOf: (id: string) => string,
  ) {}

  async boot(): Promise<void> {
    if (this.host) await this.endPrograms(this.host.kernel)
    const rows: readonly ProgramRow[] = await this.programs.rows()
    this.host = await bootWith(rows, this.fileOf, undefined, {
      pages: PAGES,
      fileRows: FILE_ROWS,
    })
    await addNameFiles(new AsRoot(this.host.files))
    const { memory, at } = this.host.kernel
    this.screens = new Screens(terminalsOf(new Kernel(memory, at, PAGE_OWNER)))
    if (this.hasPython) await this.addPython()
  }
  private async endPrograms(kernel: Kernel): Promise<void> {
    await kernel.whenTaken(() => (forceStop(kernel), true), ENDING_MS)
    const until = performance.now() + ENDING_MS
    while (programsLeft(kernel) > 0 && performance.now() < until) await Bun.sleep(LOOK_MS)
    if (programsLeft(kernel) > 0) this.unended.push(kernel)
  }
  async addPython(): Promise<void> {
    this.hasPython = true
    for (const [path, bytes] of await pythonModules(await this.programs.python()))
      await this.host.files.put(path, bytes)
  }
  begin = (files: TextFiles): Promise<void> =>
    beginWith(
      (run) => this.run(run),
      (path, bytes, mode) => this.host.files.put(path, bytes, mode),
      files,
    )
  async run(run: Run): Promise<Ran> {
    const { host } = this
    const ran = await inTime(sh(host, "", launchOf(run)), run.limitMs)
    if (ran) return ran
    const where = host.describe()
    await this.boot()
    return { out: "", err: `it did not end in ${run.limitMs} ms: ${where}`, status: HUNG }
  }
  async open(
    argv: readonly string[],
    env?: Readonly<Record<string, string>>,
    limitMs?: number,
  ): Promise<Terminal> {
    const { host, screens } = this
    const plan = { argv, env: { ...ENV, ...env }, rows: ROWS, columns: COLUMNS }
    const { terminal, ended } = await openSession(host, terminalsOf(host.kernel), plan)
    const talk = new Talk(limitMs)
    talk.screen = screens.attach(terminal, talk.onOutput)
    talk.exit = ended.then(statusOf, () => HUNG)
    return talk
  }
  async left(): Promise<readonly string[]> {
    const { processes } = this.host.kernel.counts()
    const before = this.unended.reduce((sum, kernel) => sum + programsLeft(kernel), 0)
    return (processes === 0 ? [] : [`${processes} processes go on`]).concat(
      before === 0 ? [] : [`${before} processes go on in a kernel from before`],
    )
  }
  async audit(): Promise<readonly string[]> {
    const { kernel, files } = this.host
    return auditFiles(kernel, files).concat(kernel.audit(), auditAdded(kernel)).map(String)
  }
  describe = async (): Promise<string> => this.host.describe()
  async dispose(): Promise<void> {}
}
