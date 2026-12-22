/** The Worker that holds the kernel and every program. */
import { loadWafflifyCompanion } from "../../packages/waffle/interrupt/wafflify.ts"
import { abuse, crowd, grow, interrupt, neighbour } from "./abuse.ts"
import { CASES } from "./cases.ts"
import { Kernel, type Options } from "./kernel.ts"
import { ENV, loadPrograms, type ProgramRow } from "./load.ts"
import { importCosts } from "./imports-cost.ts"
import { loop, sh, spawnLoop, storm } from "./shell.ts"
import { stackFault } from "./stack-fault.ts"

let kernel: Kernel
let diagnostics = ""

async function bytesOf(url: string): Promise<Uint8Array> {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`GET ${url}: ${res.status}`)
  return new Uint8Array(await res.arrayBuffer())
}
async function synthesizer(): Promise<(source: Uint8Array) => Uint8Array> {
  const synthesize = await loadWafflifyCompanion(new URL("/wafflify.wasm", location.origin))
  return (source) => synthesize(source).bytes
}

const ops = {
  async boot(options: Partial<Options> = {}) {
    kernel?.stop()
    kernel = new Kernel({ ...options, synthesizer, diagnostic: (text) => void (diagnostics += text) })
    const rows = (await (await fetch("/programs/manifest.json")).json()) as { programs: ProgramRow[] }
    await loadPrograms(kernel, rows.programs, (id) => bytesOf(`/programs/${id}.wasm`))
    kernel.tree.install("/usr/bin/guest", await bytesOf("/guest.wasm"), 0o755)
    return rows.programs.length
  },
  async install(files: readonly { path: string; bytes: Uint8Array }[]) {
    for (const { path, bytes } of files) kernel.tree.install(path, bytes)
  },
  sh: (script: string) => sh(kernel, script),
  loop: (command: string, count: number, batches: number, phases: boolean) => loop(kernel, command, count, batches, phases),
  async check() {
    const bad: unknown[] = []
    for (const [script, out, status = 0] of CASES) {
      const got = await sh(kernel, script)
      if (got.out !== out || got.status !== status || kernel.processCount !== 0) bad.push({ script, got, out })
    }
    return { total: CASES.length, bad, diagnostics }
  },
  spawnLoop: (program: string, count: number, batches: number) => spawnLoop(kernel, program, count, batches),
  storm: (command: string, commands: number, limitMs: number) => storm(kernel, command, commands, limitMs),
  importCosts,
  stackFault,
  diagnostics: async () => diagnostics,
  abuse: () => abuse(kernel),
  /** Run one program without a shell. */
  async direct(argv: readonly string[]) {
    const { code, signal } = await kernel.run({ argv, env: ENV, cwd: "/work", stdout: () => {}, stderr: () => {} })
    return `code ${code} signal ${signal}`
  },
  interrupt: (argv: readonly string[]) => interrupt(kernel, argv),
  neighbour: (guest: string) => neighbour(kernel, guest),
  crowd: (asked: number) => crowd(kernel, asked),
  grow: (mib: number) => grow(kernel, mib),
  counters: async () => ({ ...kernel.counters }),
  describe: async () => kernel.describe() + diagnostics,
}
export type Ops = typeof ops

/** Run a shell script file and pass its output on as it comes. */
async function stream(id: number, args: readonly string[], cwd: string): Promise<{ status: number; err: string }> {
  const text = new TextDecoder()
  let err = ""
  const exit = await kernel.run({
    argv: ["/usr/bin/dash"].concat(args),
    env: ENV,
    cwd,
    stdout: (bytes) => postMessage({ id, text: text.decode(bytes, { stream: true }) }),
    stderr: (bytes) => void (err += new TextDecoder().decode(bytes)),
  })
  return { status: exit.signal ? 128 + exit.signal : exit.code, err: err + diagnostics }
}

onmessage = async ({ data: { id, op, args } }: MessageEvent<{ id: number; op: keyof Ops | "stream"; args: unknown[] }>) => {
  try {
    const value = op === "stream" ? await stream(id, args[0] as string[], args[1] as string) : await (ops[op] as (...args: unknown[]) => Promise<unknown>)(...args)
    postMessage({ id, value })
  } catch (error) {
    postMessage({ id, error: `${String(error)}\n${(error as Error).stack ?? ""}\n${diagnostics}` })
  }
}
