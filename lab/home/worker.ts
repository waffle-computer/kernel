/** The Worker that holds the kernel and every program. */
import { loadWafflifyCompanion } from "../../packages/waffle/interrupt/wafflify.ts"
import { CASES } from "./cases.ts"
import { Kernel, type Options } from "./kernel.ts"
import { loadPrograms, type ProgramRow } from "./load.ts"
import { loop, sh } from "./shell.ts"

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
    return rows.programs.length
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
  counters: async () => ({ ...kernel.counters }),
  describe: async () => kernel.describe() + diagnostics,
}
export type Ops = typeof ops

onmessage = async ({ data: { id, op, args } }: MessageEvent<{ id: number; op: keyof Ops; args: unknown[] }>) => {
  try {
    const value = await (ops[op] as (...args: unknown[]) => Promise<unknown>)(...args)
    postMessage({ id, value })
  } catch (error) {
    postMessage({ id, error: `${String(error)}\n${(error as Error).stack ?? ""}\n${diagnostics}` })
  }
}
