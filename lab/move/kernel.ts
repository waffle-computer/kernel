/** The joined kernel under Bun with one test program in it. Usage: bun kernel.ts NAME, which prints one line of JSON. */
import { auditFiles } from "../combined/audit.ts"
import { bootWith, releasedPrograms } from "../combined/check.ts"
import { ENV, run } from "../combined/driver.ts"
import { PROGRAMS } from "../combined/places.ts"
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

const [name] = process.argv.slice(2) as [string]
const fixture = fixtures().find((one) => one.name === name)
if (!fixture) throw new Error(`no test program ${name}`)
const rows = (await releasedPrograms()).filter(({ id }) => HELPERS.includes(id)).concat({ id: name, path: `/bin/${name}`, aliases: [] })
const host = await bootWith(rows, (id) => `${id === name ? BUILT : PROGRAMS}/${id}.wasm`)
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
