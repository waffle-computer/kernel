/** The faults of `cases.ts` that need no page, under Bun in one Worker. Usage: check.ts [NUMBER OR PART OF A NAME]... */
import { readFile } from "node:fs/promises"
import { pathToFileURL } from "node:url"
import { loadWafflifyCompanion } from "../../packages/waffle/interrupt/wafflify.ts"
import "../terminals/install.ts"
import { AdmissionOffice } from "../combined/admission-office.ts"
import { boot } from "../combined/check.ts"
import { companionOf, forkFile, forkInside, isPacked, packedOf } from "../combined/compile.ts"
import { sh } from "../combined/driver.ts"
import type { HostOptions } from "../combined/host.ts"
import { GUESTS, PROGRAMS, WAFFLIFY } from "../combined/places.ts"
import type { SuspendHost } from "../combined/suspend-host.ts"
import { addDevices } from "../terminals/devices.ts"
import { Pending } from "../late/pending.ts"
import { chosen, Helper, LATER, type LatePlace, PROGRAM_MODE } from "./cases.ts"
import { Later } from "./later.ts"
import { outsider } from "./outsider.ts"

const HANG_MS = Number(process.env.HANG_MS ?? 15_000)
const plain = new Uint8Array(await readFile(`${GUESTS}/plain.wasm`))
const synthesize = await loadWafflifyCompanion(pathToFileURL(WAFFLIFY))
const office = new AdmissionOffice(() => new Worker(new URL("admission-worker.ts", import.meta.url).href))
let isCutOff = false
const companion: HostOptions["companion"] = async (source, module, file) => {
  if (isCutOff) return new Promise(() => {})
  return WebAssembly.compile(forkInside(module) ?? (isPacked(source) ? await readFile(`${PROGRAMS}/${forkFile(packedOf(module).id, file)}`) : companionOf(source, (from) => synthesize(from).bytes)))
}
const lines: string[] = []
let host: SuspendHost
let pending: Pending | undefined
const later = new Later((path, bytes) => host.files.put(path, bytes))
const want: HostOptions["want"] = (question) => void setImmediate(() => pending!.ask(question))
const place: LatePlace = {
  async start() {
    isCutOff = false
    host = await boot(process.env.TRACE ? (line) => void lines.push(line) : undefined, { companion, want, away: (source, checked, signal) => office.prepare(source, checked, signal) }, ["faults"])
    addDevices(host.files)
    const { files, kernel } = host
    pending = new Pending(kernel, files, later, (ino, source, bytes) => files.patient(() => files.fillContents(ino, source, bytes)))
    await files.patient(() => files.giveDir(LATER) || files.awaitNames(LATER))
  },
  sh: (script) => sh(host, script),
  bring: async (path, about) => host.files.put(path, outsider(plain, about), about?.mode ?? PROGRAM_MODE),
  load: (names) => void (later.names = names),
  write: async (path, script) => host.files.put(path, new TextEncoder().encode(script), PROGRAM_MODE),
  async silence(helper) {
    if (helper !== Helper.ForkModule) throw new Error(`there is no ${helper} here`)
    isCutOff = true
  },
}

let bad = 0
const cases = chosen(process.argv.slice(2)).flatMap((each) => ("inPage" in each ? [] : [{ fault: each.fault, name: each.name, run: "run" in each ? each.run : each.late }]))
for (const { fault, name, run } of cases) {
  lines.length = 0
  const error = await Promise.race([run(place).then(() => undefined, String), Bun.sleep(HANG_MS).then(() => `HANG ${host.describe()}`)])
  if (error) bad++
  console.log("bun", fault, error ? "BAD " : "good", name, error?.slice(0, 3000) ?? "")
  if (error) console.log(lines.slice(-80).join(""))
}
console.log("bun", `${cases.length - bad} of ${cases.length} right`)
process.exit(cases.length === 0 ? 1 : bad)
