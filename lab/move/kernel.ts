/** The joined kernel under Bun with one test program in it. Usage: bun kernel.ts NAME, which prints one line of JSON. */
import { readFile } from "node:fs/promises"
import { pathToFileURL } from "node:url"
import { loadWafflifyCompanion } from "../../packages/waffle/interrupt/wafflify.ts"
import { auditFiles } from "../combined/audit.ts"
import { ENV, run } from "../combined/driver.ts"
import { Files } from "../combined/files.ts"
import { Spread } from "../combined/host.ts"
import { Kernel } from "../combined/kernel/kernel.ts"
import { KERNEL_BYTES } from "../combined/kernel/layout.ts"
import { PROGRAMS, WAFFLIFY } from "../combined/places.ts"
import { SuspendHost } from "../combined/suspend-host.ts"
import { installImage, loadImage, type ProgramRow, SystemImage } from "../combined/system-image.ts"
import { LAB_SIZES, layoutOf } from "../files/src/shared/layout.ts"
import { SharedStore } from "../files/src/shared/shared-store.ts"
import { fixtures } from "./fixtures.ts"
import { BUILT } from "./places.ts"

/** What some of the tests start beside themselves. */
const HELPERS = ["dash", "cat", "echo", "ls"]

export interface Outcome {
  readonly name: string
  readonly out: string
  readonly err: string
  readonly code: number
  readonly signal: number
  readonly ms: number
  /** What the audits of the tables and the file store found afterwards. */
  readonly wrong: readonly string[]
}

async function boot(name: string): Promise<SuspendHost> {
  const manifest = JSON.parse(await readFile(`${PROGRAMS}/manifest.json`, "utf8")) as { programs: ProgramRow[] }
  const rows = manifest.programs.filter(({ id }) => HELPERS.includes(id)).concat({ id: name, path: `/bin/${name}`, aliases: [] })
  const image = new SystemImage(await loadImage(rows, async (id) => new Uint8Array(await readFile(`${id === name ? BUILT : PROGRAMS}/${id}.wasm`))))
  const at = layoutOf(LAB_SIZES)
  const memory = new SharedArrayBuffer(at.bytes)
  SharedStore.format(memory, at, false)
  const files = new Files(memory, at, 1)
  installImage(files, image)
  const synthesize = await loadWafflifyCompanion(pathToFileURL(WAFFLIFY))
  const host = new SuspendHost(new Kernel(new SharedArrayBuffer(KERNEL_BYTES), 0), files, image, {
    spread: Spread.NONE,
    askTurn: (turn) => void setImmediate(turn),
    synthesizer: async () => (source) => synthesize(source).bytes,
    diagnostic: (text) => process.stderr.write(text),
  })
  host.open()
  return host
}

const [name] = process.argv.slice(2) as [string]
const fixture = fixtures().find((one) => one.name === name)
if (!fixture) throw new Error(`no test program ${name}`)
const host = await boot(name)
const text = new TextDecoder()
let out = ""
let err = ""
const started = performance.now()
const { code, signal } = await run(host, {
  argv: [`/bin/${name}`].concat(fixture.argv),
  env: { ...ENV, ...fixture.env },
  cwd: "/",
  stdin: new Uint8Array(0),
  stdout: (bytes) => void (out += text.decode(bytes)),
  stderr: (bytes) => void (err += text.decode(bytes)),
})
const wrong = auditFiles(host.kernel, host.files).concat(host.kernel.audit()).map(String)
const outcome: Outcome = { name, out, err, code, signal, ms: performance.now() - started, wrong }
await Bun.write(Bun.stdout, `${JSON.stringify(outcome)}\n`)
process.exit(0)
