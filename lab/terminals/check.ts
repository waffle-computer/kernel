/** The cases under Bun: one Worker's host and the page in one thread. Usage: check.ts [PART OF A NAME...] */
import { auditAdded, terminalsOf, watchesFor } from "./install.ts"
import { boot } from "../combined/check.ts"
import { sh } from "../combined/driver.ts"
import { Files } from "../combined/files.ts"
import { Kernel } from "../combined/kernel/kernel.ts"
import { bufferOf } from "../combined/kernel/memory.ts"
import { PAGE_OWNER } from "../combined/kernel/layout.ts"
import { type Place, runCases } from "./cases.ts"
import { addDevices } from "./devices.ts"
import { ENV } from "./env.ts"
import { Outside } from "./outside.ts"
import { PageWatches } from "./page-watch.ts"
import { Screens } from "./screen.ts"
import { openSession } from "./session.ts"
import { Talk } from "./talk.ts"

const HANG_MS = Number(process.env.HANG_MS ?? 60_000)
const lines: string[] = []
const host = await boot(process.env.TRACE ? (line) => void lines.push(line) : undefined)
await addDevices(host.files)
const page = new Kernel(host.kernel.memory, host.kernel.at, PAGE_OWNER)
const terminals = terminalsOf(page)
const screens = new Screens(terminals)
const files = new Files(bufferOf(page.memory), page.at, PAGE_OWNER + 1)
const watches = new PageWatches(page, files, watchesFor(page, files))
const place: Place = {
  async open(argv, env = ENV, gateway = 0) {
    const talk = new Talk()
    const { terminal, ended } = await openSession(host, terminalsOf(host.kernel), { argv, env, rows: 24, columns: 80, gateway })
    talk.screen = screens.attach(terminal, talk.onOutput)
    return { talk, ended, close: () => talk.screen.close() }
  },
  sh: async (script) => (await sh(host, script)).out,
  watch: (path, options) => watches.watch(path, options),
  outside: () => Outside.start(page),
}
const hang = setTimeout(() => {
  console.log(lines.slice(-80).join(""), "HANG", host.describe())
  process.exit(1)
}, HANG_MS)
const verdicts = await runCases(place, process.argv.slice(2), ({ name, ms, error }) => console.log(error ? "BAD " : "good", name, `${ms} ms`, error ?? ""))
clearTimeout(hang)
const wrong = host.kernel.audit().concat(auditAdded(page))
if (wrong.length > 0) console.log("tables", wrong)
if (verdicts.some(({ error }) => error)) console.log(lines.slice(-80).join(""))
const bad = verdicts.filter(({ error }) => error).length
console.log(`${verdicts.length - bad} of ${verdicts.length} right`)
process.exit(verdicts.length === 0 ? 1 : bad + wrong.length)
