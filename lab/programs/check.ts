/**
 * Run the cases on the joined kernel under Bun, in one Worker without a disk, and compare with what Linux printed.
 * Usage: bun check.ts [PROGRAM,...] [dash|bash]. LAB_PROGRAMS must have the whole release.
 */
import { boot } from "../combined/check.ts"
import { ENV, run } from "../combined/driver.ts"
import type { SuspendHost } from "../combined/suspend-host.ts"
import { auditFiles } from "../combined/audit.ts"
import { PYTHON_MODULES } from "../combined/places.ts"
import { CASES, type Case } from "./cases.ts"
import type { Answer } from "./linux.ts"
import { PYTHON_PATH, pythonModules } from "./python.ts"

const LIMIT_MS = 8_000
const answers = (await Bun.file(`${import.meta.dir}/expected.json`).json()) as Record<string, Answer>
const wanted = process.argv[2]?.split(",").filter(Boolean)
const shells = process.argv[3] ? [process.argv[3]] : ["dash", "bash"]
const modules = await pythonModules(await Bun.file(PYTHON_MODULES).bytes())
const text = new TextDecoder()
const TRACE = process.env.TRACE

interface Got { readonly out: string; readonly err: string; readonly status: number }
/** Each script gets a kernel of its own, so one that breaks something says nothing about the next. */
async function start(id: string, notes: string[], lines: string[]): Promise<SuspendHost> {
  const host = await boot(TRACE ? (line) => void lines.push(line) : undefined, { diagnostic: (note) => void notes.push(note) })
  if (id === "python") for (const [path, bytes] of modules) await host.files.put(path, bytes)
  return host
}
async function attempt(host: SuspendHost, shell: string, script: string): Promise<Got | undefined> {
  let out = ""
  let err = ""
  const exit = run(host, { argv: [`/usr/bin/${shell}`, "-c", script], env: { ...ENV, PYTHONPATH: PYTHON_PATH }, cwd: "/work", stdout: (bytes) => void (out += text.decode(bytes)), stderr: (bytes) => void (err += text.decode(bytes)) })
  const done = await Promise.race([exit, Bun.sleep(LIMIT_MS)])
  return done ? { out, err, status: done.signal ? 128 + done.signal : done.code } : { out, err: `${err}\nHANG\n${host.describe()}`, status: -1 }
}

const failed = new Map<string, number>()
let total = 0
async function check(shell: string, { id, script, out }: Case): Promise<void> {
  total++
  const notes: string[] = []
  const lines: string[] = []
  const host = await start(id, notes, lines)
  const got = (await attempt(host, shell, script))!
  const want = out ?? answers[script]!.out
  const leaks = got.status < 0 ? [] : auditFiles(host.kernel, host.files).concat(host.kernel.audit())
  if (TRACE) console.log(lines.slice(-200).join(""))
  if (got.out === want && leaks.length === 0) return
  failed.set(`${shell} ${id}`, (failed.get(`${shell} ${id}`) ?? 0) + 1)
  console.log(`---- ${shell} ${id}: ${script.slice(0, 160)}\nwant ${JSON.stringify(want).slice(0, 700)}\ngot  ${JSON.stringify(got.out).slice(0, 700)}\nstatus ${got.status} err ${got.err.slice(-900)} ${notes.join("").slice(-500)} ${leaks.join("; ").slice(0, 300)}`)
}
for (const shell of shells) {
  for (const each of CASES) {
    if ((each.bash && shell !== "bash") || (wanted && !wanted.includes(each.id))) continue
    await check(shell, each)
  }
}
console.log(`${total - Array.from(failed.values()).reduce((sum, n) => sum + n, 0)} of ${total} right`, Object.fromEntries(failed))
process.exit(failed.size)
