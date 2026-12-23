/** The new kernel in a page. */
import type { ExitStatus, Launch, Result } from "../../../../../lab/combined/driver.ts"
import { current, ops } from "../../../../../lab/combined/page.ts"
import { addDevices } from "../../../../../lab/terminals/devices.ts"
import { CASES, runCases } from "../../../../../lab/terminals/cases.ts"
import { place, screens } from "../../../../../lab/terminals/page.ts"
import type { Terminal } from "../../programs/case.ts"
import { expose } from "./in-page.ts"
import {
  COLUMNS,
  EMPTY,
  EMPTY_MS,
  ENV,
  HUNG,
  type Machine,
  modeOf,
  placeOf,
  type Ran,
  ROOT,
  ROWS,
  type Run,
  SIGNALLED,
  type TextFiles,
  WORK,
} from "./machine.ts"
import { fetchedPrograms } from "./programs.ts"
import { pythonModules } from "./python.ts"
import { Talk } from "./talk.ts"

const encoder = new TextEncoder()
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
    screens()
    await addDevices(current().files)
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
  async begin(files: TextFiles): Promise<void> {
    const { err } = await this.run({
      argv: ["/usr/bin/dash", "-c", EMPTY],
      cwd: "/",
      limitMs: EMPTY_MS,
    })
    if (err) throw new Error(`cannot empty ${WORK}: ${err}`)
    for (const [path, text] of Object.entries(files))
      await this.put(placeOf(path), encoder.encode(text), modeOf(text))
  }
  async run({ argv, env, input, cwd = WORK, asRoot, limitMs }: Run): Promise<Ran> {
    const launch: Partial<Launch> = {
      argv,
      cwd,
      env: { ...ENV, ...env },
      ...(input !== undefined && { stdin: encoder.encode(input) }),
      ...(asRoot && { user: ROOT }),
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), limitMs)
    })
    const ended = await Promise.race([current().call<Result>("sh", ["", launch]), late])
    clearTimeout(timer)
    if (ended) return ended
    const where = String(await ops.whereabouts!())
    await this.boot()
    return { out: "", err: `it did not end in ${limitMs} ms: ${where}`, status: HUNG }
  }
  async open(argv: readonly string[], env?: Readonly<Record<string, string>>): Promise<Terminal> {
    const plan = { argv, env: { ...ENV, ...env }, rows: ROWS, columns: COLUMNS }
    const { terminal, pid } = await current().call<Session>("openSession", [plan])
    const talk = new Talk()
    talk.screen = screens().attach(terminal, talk.onOutput)
    talk.exit = current()
      .call<ExitStatus>("endOf", [pid])
      .then(statusOf, () => HUNG)
    return talk
  }
  async left(): Promise<readonly string[]> {
    const { processes } = await current().call<{ processes: number }>("counts", [])
    return processes === 0 ? [] : [`${processes} processes go on`]
  }
  audit = (): Promise<readonly string[]> => current().audit()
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
