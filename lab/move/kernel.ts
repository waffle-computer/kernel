/**
 * The joined kernel under Bun with one test program in it. Usage: bun kernel.ts NAME, which prints one line of JSON.
 * With `LAB_HEAP_DISK=1` the files are in the disk Worker's own memory, and the shared memory is only their cache.
 */
import { auditFiles } from "../combined/audit.ts"
import { bootWith, releasedPrograms } from "../combined/check.ts"
import { ENV, run } from "../combined/driver.ts"
import { P } from "../combined/kernel/layout.ts"
import { PROGRAMS } from "../combined/places.ts"
import { ROOT_INO } from "../files/src/store.ts"
import { fixtures } from "./fixtures.ts"
import type { HeapDiskSetup } from "./heap-disk-worker.ts"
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
/** Today's limit for all files that are only in memory. */
const HEAP_LIMIT = 512 * 2 ** 20
async function openOnHeap(memory: WebAssembly.Memory, at: HeapDiskSetup["at"]): Promise<void> {
  const worker = new Worker(new URL("./heap-disk-worker.ts", import.meta.url))
  await new Promise((resolve, reject) => {
    worker.onmessage = resolve
    worker.onerror = reject
    worker.postMessage({ memory, at, limit: HEAP_LIMIT } satisfies HeapDiskSetup)
  })
}
const host = await bootWith(rows, (id) => `${id === name ? BUILT : PROGRAMS}/${id}.wasm`, undefined, {}, process.env.LAB_HEAP_DISK ? openOnHeap : undefined)
/** The user that libc says a program runs as. */
const LIBC_USER = 1000
// The prototype starts programs as root unless somebody says otherwise.
const { kernel } = host
const createHost = kernel.createHost.bind(kernel)
kernel.createHost = (worker) => {
  const slot = createHost(worker)
  kernel.setProc(slot, P.Uid, LIBC_USER)
  kernel.setProc(slot, P.Gid, LIBC_USER)
  return slot
}
// Every test starts in `/` and writes there or in `/tmp`, also where programs run as an ordinary user.
host.files.actFor(0, 0)
for (const [folder, mode] of [["/", 0o777], ["/tmp", 0o1777]] as const) {
  const opened = host.files.chmod(ROOT_INO, folder, mode)
  if (opened !== 0) throw new Error(`cannot open ${folder} for everybody: ${opened}`)
}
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
