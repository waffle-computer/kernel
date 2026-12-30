/** The new kernel in Bun: its tables, its files and all programs in one thread. It has no disk. */
import { stopSystem } from "../processes.ts"
import { countsOf } from "../audit/counts.ts"
import { bootWith, pageFor } from "../check.ts"
import { type ExitStatus, sh } from "../worker/driver.ts"
import { programsLeft } from "../../../kernel/tables/apps.ts"
import type { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { AsRoot } from "../../../kernel/page/own/as-root.ts"
import { addNameFiles } from "../../../kernel/page/own/name-files.ts"
import { inTypeScript } from "../../../kernel/page/own/page-in-typescript.ts"
import type { WorkerKernel } from "../../../kernel/worker/task/binding.ts"
import { addedTo } from "../../../kernel/core-install.ts"
import { Screens } from "../../../../../lab/terminals/screen.ts"
import { openSession } from "../../../../../lab/terminals/session.ts"
import type { Terminal } from "../../programs/case.ts"
import { beginRoot, besideHost, endRoot } from "../scene.ts"
import { whoWaits } from "../who-waits.ts"
import type { World } from "../world.ts"
import {
  beginWith,
  COLUMNS,
  DIRECTORY,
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
import { coreNamed } from "../core/builds.ts"
import { auditKernel } from "../audit/kernel.ts"
import { auditFiles } from "../audit/files.ts"
import { auditFeatures } from "../audit/features.ts"
import { mountSharedMemory } from "./shared-memory.ts"

/** 32 MiB, because nothing can go to a disk. Python's modules take 15 of them, and a case has to have room beside them. */
const PAGES = 8192
/** The programs and Python take about 1,100, and a case makes 3,000 of its own. */
const FILE_ROWS = 8192
/** Every program looks many times in a second whether it has to end. */
const ENDING_MS = 5000
const LOOK_MS = 5

const statusOf = ({ code, signal }: ExitStatus): number => (signal ? SIGNALLED + signal : code)

/** Only the comparison keeps the tables of terminals beside its kernel. */
const comparedTerminals = (kernel: WorkerKernel) => addedTo(inTypeScript(kernel)).terminals

export class NewInBun implements Machine {
  private host!: SuspendHost
  private screens!: Screens
  /** Makes the files of a case. */
  private scene!: World
  private hasPython = false
  /** Kernels from before whose programs did not end. They still take time from this thread. */
  private readonly unended: WorkerKernel[] = []
  /** So many processes are there before any program. With the core in Rust the page has one for its files, and keeps it. */
  private kept = 0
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
    const { page, files, core } = pageFor(this.host.files)
    await mountSharedMemory(files)
    await addNameFiles(new AsRoot(files))
    this.screens = new Screens(core?.terminals ?? addedTo(inTypeScript(page)).terminals)
    this.kept = countsOf(this.host.kernel).processes
    this.scene = await besideHost(this.host)
    if (this.hasPython) await this.addPython()
  }
  private async endPrograms(kernel: WorkerKernel): Promise<void> {
    await kernel.mutex.whenFree(() => stopSystem(kernel), ENDING_MS)
    const until = performance.now() + ENDING_MS
    while (programsLeft(kernel) > 0 && performance.now() < until) await Bun.sleep(LOOK_MS)
    if (programsLeft(kernel) > 0) this.unended.push(kernel)
  }
  async addPython(): Promise<void> {
    this.hasPython = true
    for (const [path, bytes] of await pythonModules(await this.programs.python()))
      this.put(path, bytes)
  }
  /** The process that does it ends at once, because a case may look at all that are there. */
  private put(path: string, bytes: Uint8Array, mode?: number): void {
    const { scene } = this
    beginRoot(scene)
    try {
      const parent = path.replace(DIRECTORY, "")
      if (parent) scene.root.mkdir(parent)
      scene.root.put(path, bytes, mode)
    } finally {
      endRoot(scene)
    }
  }
  begin = (files: TextFiles): Promise<void> =>
    beginWith(
      (run) => this.run(run),
      async (path, bytes, mode) => this.put(path, bytes, mode),
      files,
    )
  async run(run: Run): Promise<Ran> {
    const { host } = this
    const ran = await inTime(sh(host, "", launchOf(run)), run.limitMs)
    if (ran) return ran
    const where = this.whereabouts()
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
    const terminals = host.core ? undefined : comparedTerminals(host.kernel)
    const { terminal, ended } = await openSession(host, terminals, plan)
    const talk = new Talk(limitMs)
    talk.screen = screens.attach(terminal, talk.onOutput)
    talk.exit = ended.then(statusOf, () => HUNG)
    return talk
  }
  async left(): Promise<readonly string[]> {
    const processes = countsOf(this.host.kernel).processes - this.kept
    const before = this.unended.reduce((sum, kernel) => sum + programsLeft(kernel), 0)
    return (processes === 0 ? [] : [`${processes} processes go on`]).concat(
      before === 0 ? [] : [`${before} processes go on in a kernel from before`],
    )
  }
  async audit(): Promise<readonly string[]> {
    const { kernel, files } = this.host
    const core = coreNamed(process.env.LAB_CORE)
    return auditFiles(kernel, files)
      .concat(auditKernel(kernel, { core }), auditFeatures(kernel))
      .map(String)
  }
  private whereabouts(): string {
    const { host } = this
    return [host.describe()].concat(whoWaits(host.kernel)).join("\n")
  }
  describe = async (): Promise<string> => this.whereabouts()
  async dispose(): Promise<void> {}
}
