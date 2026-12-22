/** Run shell commands on the joined kernel under Bun, in one Worker without a disk, and compare their output. */
import { readFile } from "node:fs/promises"
import { pathToFileURL } from "node:url"
import { loadWafflifyCompanion } from "../../packages/waffle/interrupt/wafflify.ts"
import { checkedOf } from "../core-rust/checked.ts"
import { buildOf, type Core, type CoreModules } from "../core-rust/core.ts"
import { SharedStore } from "../files/src/shared/shared-store.ts"
import { CASES } from "../home/cases.ts"
import { auditFiles } from "./audit.ts"
import { sh } from "./driver.ts"
import { EXEC_CASES } from "./exec-cases.ts"
import { FILE_CASES } from "./file-cases.ts"
import { Files } from "./files.ts"
import { GUEST_NAMES } from "./guest-names.ts"
import { type HostOptions, Spread } from "./host.ts"
import { Kernel } from "./kernel/kernel.ts"
import { bufferOf, newMemory, storeLayout } from "./kernel/memory.ts"
import { GUESTS, PROGRAMS, WAFFLIFY } from "./places.ts"
import { PROC_CASES } from "./proc-cases.ts"
import { SuspendHost } from "./suspend-host.ts"
import { installImage, loadImage, type ProgramRow, SystemImage } from "./system-image.ts"
import { VFORK_CASES } from "./vfork-cases.ts"

const HANG_MS = 8000
const CORE = `${import.meta.dir}/../core-rust/out`
async function loadCore(core: Core, tables: WebAssembly.Memory): Promise<CoreModules> {
  const [kernel, bridge] = await Promise.all(["kernel", "bridge"].map(async (name) => WebAssembly.compile(await Bun.file(`${CORE}/${buildOf(core)}/${name}.wasm`).arrayBuffer()))) as [WebAssembly.Module, WebAssembly.Module]
  return { kernel, bridge, tables }
}

export async function boot(trace?: (line: string) => void, more: Partial<HostOptions> = {}): Promise<SuspendHost> {
  const manifest = JSON.parse(await readFile(`${PROGRAMS}/manifest.json`, "utf8")) as { programs: ProgramRow[] }
  const rows = manifest.programs.concat(GUEST_NAMES.map((id) => ({ id, path: `/usr/bin/${id}`, aliases: [] })))
  const image = new SystemImage(await loadImage(rows, async (id) => new Uint8Array(await readFile(`${GUEST_NAMES.includes(id) ? GUESTS : PROGRAMS}/${id}.wasm`))))
  const at = storeLayout()
  const whole = newMemory(at)
  const memory = bufferOf(whole)
  SharedStore.format(memory, at, false)
  const files = new Files(memory, at, 1)
  installImage(files, image)
  const synthesize = await loadWafflifyCompanion(pathToFileURL(WAFFLIFY))
  const core = process.env.LAB_CORE as Core | undefined
  const host = new SuspendHost(new Kernel(whole, at, 0), files, image, {
    core: core ? await loadCore(core, whole) : undefined,
    spread: Spread.NONE,
    trace,
    askTurn: (turn) => void setImmediate(turn),
    synthesizer: async () => (source) => synthesize(source).bytes,
    diagnostic: (text) => process.stderr.write(text),
    ...more,
  })
  host.open()
  return host
}

if (import.meta.main) {
  const lines: string[] = []
  const host = await boot(process.env.TRACE ? (line) => void lines.push(line) : undefined)
  const scripts = process.argv.slice(2)
  const cases = scripts.length > 0 ? scripts.map((script) => [script, undefined, 0] as const) : CASES.concat(FILE_CASES, PROC_CASES, EXEC_CASES, VFORK_CASES)
  let bad = 0
  for (const [script, out, status = 0] of cases) {
    const hang = setTimeout(() => {
      console.log(lines.slice(-60).join(""), "HANG", script, host.describe())
      process.exit(1)
    }, HANG_MS)
    lines.length = 0
    const got = await sh(host, script)
    clearTimeout(hang)
    const wrong = auditFiles(host.kernel, host.files).concat(host.kernel.audit())
    if (out === undefined) console.log(JSON.stringify(got))
    if (wrong.length === 0 && (out === undefined || (got.out === out && got.status === status))) continue
    bad++
    console.log(lines.join(""), "BAD", JSON.stringify(script), JSON.stringify(got), "expected", JSON.stringify(out), wrong)
  }
  console.log(`${cases.length - bad} of ${cases.length} right`, JSON.stringify(host.counters), JSON.stringify(host.kernel.counts()), "answered in Rust", checkedOf(host.calls.core)?.taken.value)
  if (process.env.LOOP) await time(host, process.env.LOOP)
  process.exit(bad)
}

/** Milliseconds per command in a shell loop, with the empty loop taken off. */
async function time(host: SuspendHost, command: string): Promise<void> {
  const count = 200
  const script = (body: string): string => `i=0; while [ $i -lt ${count} ]; do ${body}; i=$((i+1)); done; echo $i`
  const times: number[] = []
  for (let i = 0; i < 20; i++) {
    const empty = await sh(host, script(":"))
    const full = await sh(host, script(`${command} >/dev/null`))
    if (full.out !== `${count}\n`) throw new Error(JSON.stringify(full))
    times.push((full.ms - empty.ms) / count)
  }
  times.sort((a, b) => a - b)
  console.log(command, "median", times[10]!.toFixed(4), "ms, fastest", times[0]!.toFixed(4))
}
