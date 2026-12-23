/** Main's runtime of today. It is the same in Bun and in a page, but for where its Workers and the programs come from. */
import {
  createRuntime,
  type PreparedReceipt,
  type Runtime,
  type RuntimeOptions,
} from "../../../index.ts"
import type { Terminal } from "../../programs/case.ts"
import {
  COLUMNS,
  DIRECTORY,
  EMPTY,
  EMPTY_MS,
  ENV,
  HUNG,
  type Machine,
  modeOf,
  placeOf,
  type Ran,
  ROWS,
  type Run,
  SIGNALLED,
  type TextFiles,
  WORK,
} from "./machine.ts"
import type { Programs } from "./programs.ts"
import { pythonModules } from "./python.ts"
import { Talk } from "./talk.ts"

const PARENTS = ["/bin", "/usr/bin", "/tmp", "/home/user", WORK]
const EXECUTABLE = 0o755
/** The shell is `/bin/sh`, which `popen` and scripts want. */
const SHELL = "dash"
const encoder = new TextEncoder()
type Exit = Awaited<ReturnType<Runtime["run"]>>["exit"]
const statusOf = (exit: Exit): number =>
  exit?.kind === "exited" ? exit.code : SIGNALLED + (exit?.code ?? 0)

export class TodayMachine implements Machine {
  private runtime!: Runtime
  constructor(
    private readonly programs: Programs,
    private readonly options: RuntimeOptions,
  ) {}

  async boot(): Promise<void> {
    const preparedReceipts = (await this.programs.receipts()) as PreparedReceipt[]
    this.runtime = createRuntime({ ...this.options, preparedReceipts })
    const { filesystem } = this.runtime
    for (const directory of PARENTS) await filesystem.mkdirp(directory)
    for (const { id, path, aliases } of await this.programs.rows()) {
      const bytes = await this.programs.bytes(id)
      const more = id === SHELL ? ["/bin/sh"] : []
      for (const each of new Set([path].concat(aliases, more)))
        await this.put(each, bytes, EXECUTABLE)
    }
  }
  async addPython(): Promise<void> {
    for (const [path, bytes] of await pythonModules(await this.programs.python()))
      await this.put(path, bytes)
  }
  private async put(path: string, bytes: Uint8Array, mode?: number): Promise<void> {
    await this.runtime.filesystem.mkdirp(path.replace(DIRECTORY, "") || "/")
    await this.runtime.filesystem.writeFile(path, bytes.slice(), { mode })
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
  async run({ argv, env, input, cwd = WORK, limitMs }: Run): Promise<Ran> {
    const texts = { out: "", err: "" }
    const to = (name: "out" | "err") => {
      const decoder = new TextDecoder()
      const onChunk = (bytes: Uint8Array) =>
        void (texts[name] += decoder.decode(bytes, { stream: true }))
      return { limitBytes: 0, onChunk }
    }
    try {
      const { exit } = await this.runtime.run(argv[0]!, argv.slice(1), {
        cwd,
        env: { ...ENV, ...env },
        deadlineMs: limitMs,
        ...(input !== undefined && { stdin: encoder.encode(input) }),
        stdout: to("out"),
        stderr: to("err"),
      })
      return { ...texts, status: statusOf(exit) }
    } catch (error) {
      return { out: texts.out, err: `${texts.err}\n${String(error)}`, status: HUNG }
    }
  }
  async open(argv: readonly string[], env?: Readonly<Record<string, string>>): Promise<Terminal> {
    const terminal = this.runtime.openTerminal({ cols: COLUMNS, rows: ROWS })
    const talk = new Talk()
    talk.screen = {
      type: (bytes) => void terminal.write(bytes),
      resize: (rows, columns) => terminal.resize(columns, rows),
      close: () => terminal.close(),
    }
    void terminal.output.pipeTo(new WritableStream({ write: talk.onOutput })).catch(() => undefined)
    const command = this.runtime.spawn(argv[0]!, argv.slice(1), {
      cwd: WORK,
      env: { ...ENV, ...env },
      terminal,
    })
    talk.exit = command.result.then(
      ({ exit }) => statusOf(exit),
      () => HUNG,
    )
    return talk
  }
  /** Today's kernel has no list of processes that a page could ask for. */
  async left(): Promise<readonly string[]> {
    return []
  }
  async audit(): Promise<readonly string[]> {
    return []
  }
  async dispose(): Promise<void> {
    await this.runtime.dispose()
  }
}
