/** The operations of `delay-ops.ts` on the kernel of `main`, where every process has a Worker of its own. */
import { createRuntime, type PreparedReceipt, type Runtime, type RuntimeTerminal } from "@waffle-os/runtime"
import { bytesOf } from "../programs/machine.ts"

interface ProgramRow {
  readonly id: string
  readonly path: string
  readonly aliases: readonly string[]
}
const ENV = { PATH: "/usr/bin:/bin", HOME: "/home/user", TERM: "xterm-256color", TMPDIR: "/tmp", LC_ALL: "C" }
const MEMORY_BYTES = 512 * 1024 * 1024
const DASH = "/usr/bin/dash"
/**
 * This terminal gives back what is typed on its own, and `cat` gets it with the end of the line. So the second one of each
 * letter is from `cat`.
 */
const LINE = new TextEncoder().encode("x\n")
const LETTER = LINE[0]!
const EACH = 2
const quiet = (): undefined => undefined

let rt: Runtime
let terminal: RuntimeTerminal
let seen = 0
let echoed: () => void = quiet
const json = async <T>(url: string): Promise<T> => JSON.parse(new TextDecoder().decode(await bytesOf(url))) as T

async function watch(): Promise<void> {
  for (const reader = terminal.output.getReader(); ; ) {
    const { done, value } = await reader.read()
    if (done) return
    for (const byte of value) if (byte === LETTER) seen++
    if (seen >= EACH) echoed()
  }
}
function key(): Promise<void> {
  seen = 0
  const back = new Promise<void>((resolve) => (echoed = resolve))
  terminal.write(LINE)
  return back
}
const ops: Readonly<Record<string, (...args: never[]) => Promise<unknown>>> = {
  async boot() {
    const { programs } = await json<{ programs: ProgramRow[] }>("/programs/manifest.json")
    const receipts = await json<Record<string, PreparedReceipt>>("/programs/receipts.json")
    rt = createRuntime({ filesystem: { storage: "memory" }, filesystemBudget: { tmpfsBytes: MEMORY_BYTES }, preparedReceipts: Object.values(receipts) })
    for (const dir of ["/usr/bin", "/tmp", "/home/user", "/work"]) await rt.filesystem.mkdirp(dir)
    for (const { id, path, aliases } of programs) {
      const bytes = await bytesOf(`/programs/${id}.wasm`)
      for (const each of new Set([path].concat(aliases))) {
        await rt.filesystem.mkdirp(each.slice(0, each.lastIndexOf("/")) || "/")
        await rt.filesystem.writeFile(each, bytes, { mode: 0o755 })
      }
    }
  },
  put: (path: string, bytes: Uint8Array, mode: number) => rt.filesystem.writeFile(path, bytes, { mode }),
  async sh(script: string) {
    let err = ""
    const { exit } = await rt.run(DASH, ["-c", script], { cwd: "/work", env: ENV, stdout: { limitBytes: 0, onChunk: quiet }, stderr: { limitBytes: 0, onChunk: (bytes) => void (err += new TextDecoder().decode(bytes)) } })
    return { status: exit?.kind === "exited" ? exit.code : -1, err }
  },
  async echoStart() {
    terminal = rt.openTerminal({ rows: 24, cols: 80 })
    rt.spawn("/usr/bin/cat", [], { env: ENV, terminal })
    void watch()
    await key()
  },
  key,
  async hogStart(script: string) {
    void rt.run(DASH, ["-c", script], { cwd: "/work", env: ENV, stdout: { limitBytes: 0, onChunk: quiet }, stderr: { limitBytes: 0, onChunk: quiet } }).catch(quiet)
  },
}
const call = (op: string, ...args: unknown[]): Promise<unknown> => ops[op]!(...(args as never[]))
Object.assign(globalThis, { lab: call, machine: call })
