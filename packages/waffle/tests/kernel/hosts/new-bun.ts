/** The new kernel in Bun: its tables, its files and all programs in one thread. It has no disk. */
import { bootWith } from "../../../../../lab/combined/check.ts"
import { type ExitStatus, sh } from "../../../../../lab/combined/driver.ts"
import { Kernel } from "../../../../../lab/combined/kernel/kernel.ts"
import { PAGE_OWNER } from "../../../../../lab/combined/kernel/layout.ts"
import type { SuspendHost } from "../../../../../lab/combined/suspend-host.ts"
import { auditFiles } from "../../../../../lab/combined/audit.ts"
import { addDevices } from "../../../../../lab/terminals/devices.ts"
import { auditAdded, terminalsOf } from "../../../../../lab/terminals/install.ts"
import { Screens } from "../../../../../lab/terminals/screen.ts"
import { openSession } from "../../../../../lab/terminals/session.ts"
import type { Terminal } from "../../programs/case.ts"
import {
  COLUMNS,
  EMPTY,
  EMPTY_MS,
  ENV,
  HUNG,
  type Machine,
  modeOf,
  placeOf,
  type ProgramRow,
  type Ran,
  ROOT,
  ROWS,
  type Run,
  SIGNALLED,
  type TextFiles,
  WORK,
} from "./machine.ts"
import type { Programs } from "./programs.ts"
import { pythonModules } from "./python.ts"
import { Talk } from "./talk.ts"

const encoder = new TextEncoder()
const statusOf = ({ code, signal }: ExitStatus): number => (signal ? SIGNALLED + signal : code)

export class NewInBun implements Machine {
  private host!: SuspendHost
  private screens!: Screens
  private hasPython = false
  constructor(
    private readonly programs: Programs,
    private readonly fileOf: (id: string) => string,
  ) {}

  async boot(): Promise<void> {
    const rows: readonly ProgramRow[] = await this.programs.rows()
    this.host = await bootWith(rows, this.fileOf)
    await addDevices(this.host.files)
    const { memory, at } = this.host.kernel
    this.screens = new Screens(terminalsOf(new Kernel(memory, at, PAGE_OWNER)))
    if (this.hasPython) await this.addPython()
  }
  async addPython(): Promise<void> {
    this.hasPython = true
    for (const [path, bytes] of await pythonModules(await this.programs.python()))
      await this.host.files.put(path, bytes)
  }
  async begin(files: TextFiles): Promise<void> {
    const { err } = await this.run({
      argv: ["/usr/bin/dash", "-c", EMPTY],
      cwd: "/",
      limitMs: EMPTY_MS,
    })
    if (err) throw new Error(`cannot empty ${WORK}: ${err}`)
    for (const [path, text] of Object.entries(files))
      await this.host.files.put(placeOf(path), encoder.encode(text), modeOf(text))
  }
  async run({ argv, env, input, cwd = WORK, asRoot, limitMs }: Run): Promise<Ran> {
    const { host } = this
    const ended = sh(host, "", {
      argv,
      cwd,
      env: { ...ENV, ...env },
      ...(input !== undefined && { stdin: encoder.encode(input) }),
      ...(asRoot && { user: ROOT }),
    })
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), limitMs)
    })
    const ran = await Promise.race([ended, late])
    clearTimeout(timer)
    if (ran) return ran
    await this.boot()
    return { out: "", err: `it did not end in ${limitMs} ms: ${host.describe()}`, status: HUNG }
  }
  async open(argv: readonly string[], env?: Readonly<Record<string, string>>): Promise<Terminal> {
    const { host, screens } = this
    const plan = { argv, env: { ...ENV, ...env }, rows: ROWS, columns: COLUMNS }
    const { terminal, ended } = await openSession(host, terminalsOf(host.kernel), plan)
    const talk = new Talk()
    talk.screen = screens.attach(terminal, talk.onOutput)
    talk.exit = ended.then(statusOf, () => HUNG)
    return talk
  }
  async left(): Promise<readonly string[]> {
    const { processes } = this.host.kernel.counts()
    return processes === 0 ? [] : [`${processes} processes go on`]
  }
  async audit(): Promise<readonly string[]> {
    const { kernel, files } = this.host
    return auditFiles(kernel, files).concat(kernel.audit(), auditAdded(kernel)).map(String)
  }
  async dispose(): Promise<void> {}
}
