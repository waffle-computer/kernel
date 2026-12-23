/** The kernel of main for `both.ts`. The programs come with their receipts, and with their copies for forks when asked for. */
import { createRuntime, type Runtime } from "@waffle-os/runtime"
import { bytesOf, expose, type Machine } from "../programs/machine.ts"
import { ENV } from "../terminals/env.ts"
import { Talk } from "../terminals/talk.ts"
import { exposeTerminals } from "./both-page.ts"
import { directoryOf, jsonOf, type ProgramRow, receiptsOf, runShell } from "./main-run.ts"

const MEMORY_BYTES = 512 * 1024 * 1024
const PARENTS = ["/bin", "/usr/bin", "/tmp", "/home/user", "/work"]
const EXECUTABLE = 0o755
const PLAIN = 0o644
const fetched: string[] = []
let rt: Runtime

const machine: Machine = {
  name: "main",
  async boot({ storage }) {
    const { programs } = await jsonOf<{ programs: ProgramRow[] }>("/programs/manifest.json")
    const receipts = await receiptsOf("waffleCopies" in globalThis ? (id) => void fetched.push(id) : undefined)
    rt = createRuntime({
      filesystem: { storage },
      ...(storage === "memory" ? { filesystemBudget: { tmpfsBytes: MEMORY_BYTES } } : {}),
      preparedReceipts: Array.from(receipts.values()),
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
  run: (options) => runShell(rt, options),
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
