/** Files and names that come late and several file systems, under Bun in one Worker: `bun lab/late/check.ts [WORD in a case's name]`. */
import { auditFiles } from "../combined/audit.ts"
import { bootWith, releasedPrograms } from "../combined/check.ts"
import { sh } from "../combined/driver.ts"
import type { HostOptions } from "../combined/host.ts"
import { PROGRAMS } from "../combined/places.ts"
import type { SuspendHost } from "../combined/suspend-host.ts"
import { check } from "../files/src/shared/check.ts"
import { CASES, type Machine, runCase, Shelf } from "./cases.ts"
import { Pending } from "./pending.ts"
import { LATE_GUESTS } from "./places.ts"
import { runVolumeCase, VOLUME_CASES } from "./volume-cases.ts"
import { Volumes } from "./volumes.ts"

/** A disk may be slow, and that is no hang. */
const HANG_MS = process.env.LAB_DISK ? 60_000 : 8000

function machineOf(host: SuspendHost, pending: Pending): Machine {
  const { files, kernel, image } = host
  const volumes = new Volumes(files)
  return {
    sh: (script) => sh(host, script),
    pend: (path, source, size, mode) => files.patient(() => files.pend(path, source, size, mode)),
    put: (path, bytes) => files.put(path, bytes),
    program: async (name) => image.bytesOf(image.entries.findIndex((entry) => entry.name === name)).slice(),
    look: () => pending.look(),
    running: () => pending.running,
    mount: (path, options) => files.patient(() => volumes.mount(path, options)),
    unmount: (path) => files.patient(() => volumes.unmount(path)),
    audit: async () => auditFiles(kernel, files).concat(kernel.audit(), check(files)),
  }
}

const lines: string[] = []
const shelf = new Shelf()
let pending: Pending | undefined
const options: Partial<HostOptions> = { want: (question) => void setImmediate(() => pending!.ask(question)) }
const rows = (await releasedPrograms()).concat({ id: "late", path: "/usr/bin/late", aliases: [] })
const host = await bootWith(rows, (id) => `${id === "late" ? LATE_GUESTS : PROGRAMS}/${id}.wasm`, process.env.TRACE ? (line) => void lines.push(line) : undefined, options)
pending = new Pending(host.kernel, host.files, shelf, (ino, source, bytes) => host.files.patient(() => host.files.fillContents(ino, source, bytes)))
const machine = (shelf.machine = machineOf(host, pending))
await host.files.patient(() => host.files.giveDir("/later") || host.files.awaitNames("/later"))

const word = process.argv[2] ?? ""
type Named = readonly [name: string, run: () => Promise<string[]>]
const all = CASES.map((each): Named => [each[0], () => runCase(machine, shelf, each)]).concat(VOLUME_CASES.map((each): Named => [each[0], () => runVolumeCase(machine, each)]))
const cases = all.filter(([name]) => name.includes(word))
let bad = 0
for (const [name, run] of cases) {
  const hang = setTimeout(() => {
    console.log(lines.slice(-60).join(""), "HANG", name, host.describe())
    process.exit(1)
  }, HANG_MS)
  lines.length = 0
  const wrong = await run()
  clearTimeout(hang)
  if (wrong.length === 0) continue
  bad++
  console.log(`${lines.join("")}BAD ${name}\n  ${wrong.join("\n  ")}`)
}
console.log(`${cases.length - bad} of ${cases.length} right`)
process.exit(bad)
