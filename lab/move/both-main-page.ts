/** The kernel of main for `both.ts`. The programs come with their receipts, and with their copies for forks when asked for. */
import { createRuntime, type PreparedReceipt, type Runtime } from "@waffle-os/runtime"
import { bytesOf, expose, type Machine, type Ran, type RunOptions } from "../programs/machine.ts"
import { ENV } from "../terminals/env.ts"
import { Talk } from "../terminals/talk.ts"
import { exposeTerminals } from "./both-page.ts"

interface ProgramRow {
  readonly id: string
  readonly path: string
  readonly aliases: readonly string[]
}
const MEMORY_BYTES = 512 * 1024 * 1024
const PARENTS = ["/bin", "/usr/bin", "/tmp", "/home/user", "/work"]
const EXECUTABLE = 0o755
const PLAIN = 0o644
const decoder = new TextDecoder()
const jsonOf = async <T>(url: string): Promise<T> => JSON.parse(decoder.decode(await bytesOf(url))) as T
const directoryOf = (path: string): string => path.slice(0, path.lastIndexOf("/")) || "/"
const fetched: string[] = []
let rt: Runtime

function withCopies([id, receipt]: [string, PreparedReceipt]): PreparedReceipt {
  if (!receipt.fork || !("waffleCopies" in globalThis)) return receipt
  const copies = (): Promise<Uint8Array> => {
    fetched.push(id)
    return bytesOf(`/programs/${id}.fork-all.wasm`)
  }
  return { ...receipt, copies } as PreparedReceipt
}
const machine: Machine = {
  name: "main",
  async boot({ storage }) {
    const { programs } = await jsonOf<{ programs: ProgramRow[] }>("/programs/manifest.json")
    const receipts = await jsonOf<Record<string, PreparedReceipt>>("/programs/receipts.json")
    rt = createRuntime({
      filesystem: { storage },
      ...(storage === "memory" ? { filesystemBudget: { tmpfsBytes: MEMORY_BYTES } } : {}),
      preparedReceipts: Object.entries(receipts).map(withCopies),
    })
    for (const dir of PARENTS) await rt.filesystem.mkdirp(dir)
    for (const { id, path, aliases } of programs) {
      const bytes = await bytesOf(`/programs/${id}.wasm`)
      for (const each of new Set([path].concat(aliases))) {
        await rt.filesystem.mkdirp(directoryOf(each))
        await rt.filesystem.writeFile(each, bytes, { mode: EXECUTABLE })
      }
    }
  },
  async run({ shell, script, cwd, env, limitMs }: RunOptions): Promise<Ran> {
    const started = performance.now()
    let out = ""
    let err = ""
    const [forOut, forErr] = [new TextDecoder(), new TextDecoder()]
    const ran = (status: number, more = ""): Ran => ({ out, err: err + more, status, ms: performance.now() - started })
    try {
      const { exit } = await rt.run(`/usr/bin/${shell}`, ["-c", script], {
        cwd, env, deadlineMs: limitMs,
        stdout: { limitBytes: 0, onChunk: (bytes) => void (out += forOut.decode(bytes, { stream: true })) },
        stderr: { limitBytes: 0, onChunk: (bytes) => void (err += forErr.decode(bytes, { stream: true })) },
      })
      return exit?.kind === "exited" ? ran(exit.code) : ran(-1, JSON.stringify(exit))
    } catch (error) {
      return ran(-1, String(error))
    }
  },
  async put(path, bytes, mode = PLAIN) {
    await rt.filesystem.mkdirp(directoryOf(path))
    await rt.filesystem.writeFile(path, bytes.slice(), { mode })
  },
  state: async () => ({ wrong: [], numbers: { copiesFetched: fetched.length } }),
  dispose: () => rt.dispose(),
}
expose(machine)

exposeTerminals(async (argv) => {
  const terminal = rt.openTerminal({ cols: 80, rows: 24 })
  const talk = new Talk()
  talk.screen = { type: (bytes) => void terminal.write(bytes), resize: (rows, cols) => terminal.resize(cols, rows), close: () => terminal.close() }
  void terminal.output.pipeTo(new WritableStream({ write: talk.onOutput })).catch(() => {})
  const command = rt.spawn(argv[0]!, argv.slice(1), { cwd: "/work", env: ENV, terminal })
  const ended = command.result.then(({ exit }) => exit, (error: unknown) => talk.onOutput(new TextEncoder().encode(`[ended: ${String(error)}]`)))
  return { talk, ended, close: () => terminal.close() }
})
