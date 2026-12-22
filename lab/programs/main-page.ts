/** The kernel of `main` behind `Machine`. */
import { createRuntime, type PreparedReceipt, type Runtime } from "@waffle-os/runtime"
import { bytesOf, expose, type Machine, type Ran, type RunOptions } from "./machine.ts"

interface ProgramRow {
  readonly id: string
  readonly path: string
  readonly aliases: readonly string[]
}
const MEMORY_BYTES = 512 * 1024 * 1024
const PARENTS = ["/bin", "/usr/bin", "/tmp", "/home/user", "/work"]
const decoder = new TextDecoder()
let rt: Runtime

const machine: Machine = {
  name: "main",
  async boot({ storage }) {
    const { programs } = JSON.parse(decoder.decode(await bytesOf("/programs/manifest.json"))) as { programs: ProgramRow[] }
    const receipts = JSON.parse(decoder.decode(await bytesOf("/programs/receipts.json"))) as Record<string, PreparedReceipt>
    rt = createRuntime({
      filesystem: { storage },
      ...(storage === "memory" ? { filesystemBudget: { tmpfsBytes: MEMORY_BYTES } } : {}),
      preparedReceipts: Object.values(receipts),
    })
    for (const dir of PARENTS) await rt.filesystem.mkdirp(dir)
    for (const { id, path, aliases } of programs) {
      const bytes = await bytesOf(`/programs/${id}.wasm`)
      for (const each of new Set([path].concat(aliases, id === "dash" ? ["/bin/sh", "/usr/bin/sh"] : []))) {
        await rt.filesystem.mkdirp(each.slice(0, each.lastIndexOf("/")) || "/")
        await rt.filesystem.writeFile(each, bytes, { mode: 0o755 })
      }
    }
  },
  async run({ shell, script, cwd, env, limitMs }: RunOptions): Promise<Ran> {
    const started = performance.now()
    let out = ""
    let err = ""
    const [forOut, forErr] = [new TextDecoder(), new TextDecoder()]
    try {
      const { exit } = await rt.run(`/usr/bin/${shell}`, ["-c", script], {
        cwd, env, deadlineMs: limitMs,
        stdout: { limitBytes: 0, onChunk: (bytes) => void (out += forOut.decode(bytes, { stream: true })) },
        stderr: { limitBytes: 0, onChunk: (bytes) => void (err += forErr.decode(bytes, { stream: true })) },
      })
      const ms = performance.now() - started
      if (exit?.kind === "exited") return { out, err, status: exit.code, ms }
      return { out, err: `${err}${JSON.stringify(exit)}`, status: -1, ms }
    } catch (error) {
      return { out, err: `${err}${String(error)}`, status: -1, ms: performance.now() - started }
    }
  },
  async put(path, bytes, mode = 0o644) {
    await rt.filesystem.mkdirp(path.slice(0, path.lastIndexOf("/")))
    await rt.filesystem.writeFile(path, bytes.slice(), { mode })
  },
  state: async () => ({ wrong: [], numbers: {} }),
  dispose: () => rt.dispose(),
}
expose(machine)
