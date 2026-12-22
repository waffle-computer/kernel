/**
 * Where the time of the five calls goes, with `perf`. Function by function in Chromium. In Firefox and WebKit only how
 * much is code that the engine made from ours, and how much is the engine itself.
 * Usage: bun profile.ts ENGINE VERSION [CASE...]. The cases are those of `core cost`.
 */
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import type { Result } from "../driver.ts"
import { type Engine, openLab } from "../browsers.ts"
import { SCRATCH } from "../places.ts"

const [engine, version, ...cases] = process.argv.slice(2) as [Engine, string, ...string[]]
const RECORD_S = 2
/** The program has to be at it before the recording begins, and until after its end. */
const RUN_S = 6
const CALLS = 1_000_000
const LINES = 14
const seen = new Set<string>()
const home = await mkdtemp(`${SCRATCH}/prof-`)
/** Firefox tells `perf` about its code when it was built for that. Playwright's was not, and its WebKit ends at once with `JSC_useJITDump`. */
Object.assign(process.env, { IONPERF: "func", PERF_SPEW_DIR: home, MOZ_DISABLE_CONTENT_SANDBOX: "1" })
// As in `measure.ts`: NVIDIA's driver may crash here.
if (engine === "webkit") Object.assign(process.env, { __EGL_VENDOR_LIBRARY_FILENAMES: "/usr/share/glvnd/egl_vendor.d/50_mesa.json", LIBGL_ALWAYS_SOFTWARE: "1" })
const lab = await openLab(engine, false, engine === "chromium" ? ["--no-sandbox", "--js-flags=--perf-basic-prof --interpreted-frames-native-stack"] : [])
const boot = version === "rust" ? { core: version, guests: ["core"], host: { spread: "none" } } : { guests: ["core"], host: { spread: "none", five: version } }
await lab.call("boot", boot)
async function text(command: readonly string[]): Promise<string> {
  return new Response(Bun.spawn(command as string[], { stderr: "ignore" }).stdout).text()
}
/** The processor time of every process below this script. Other jobs have browsers open too. */
async function ours(): Promise<Map<string, number>> {
  const stats = await Promise.all((await readdir("/proc")).filter((name) => /^\d+$/.test(name)).map(async (pid) => [pid, await readFile(`/proc/${pid}/stat`, "utf8").catch(() => "")] as const))
  // What follows the name in brackets: the state, the parent, and from the twelfth on the times.
  const fields = new Map(stats.filter(([, stat]) => stat).map(([pid, stat]) => [pid, stat.slice(stat.lastIndexOf(")") + 2).split(" ")]))
  const under = (pid: string): boolean => {
    const parent = fields.get(pid)?.[1]
    return parent !== undefined && (parent === String(process.pid) || under(parent))
  }
  return new Map(Array.from(fields).filter(([pid]) => under(pid)).map(([pid, all]) => [pid, Number(all[11]) + Number(all[12])]))
}
/** The one of them that works most right now: that whose Worker runs the program. */
async function busiest(): Promise<string> {
  const before = await ours()
  await Bun.sleep(300)
  const worked = Array.from(await ours(), ([pid, time]) => ({ pid, time: time - (before.get(pid) ?? time) }))
  const [most] = worked.toSorted((a, b) => b.time - a.time)
  if (!most) throw new Error("no process of the engine")
  return most.pid
}
interface Named { readonly from: number; readonly to: number; readonly name: string }
/** Chromium's own list of the functions it has compiled. `perf` does not use it, because it takes V8's memory for a file. */
async function namesOf(pid: string): Promise<Named[]> {
  const list = await readFile(`/tmp/perf-${pid}.map`, "utf8").catch(() => "")
  return list.trim().split("\n").map((line) => {
    const [from, size, ...name] = line.split(" ") as [string, string, ...string[]]
    return { from: parseInt(from, 16), to: parseInt(from, 16) + parseInt(size, 16), name: name.join(" ") }
  })
}
/** The functions in which the busiest thread was. What has no name counts for its file, or for the code the engine made. */
function show(lines: readonly string[], names: readonly Named[]): void {
  const samples = lines.flatMap((line) => {
    const [, thread, ip, name, file] = /^(.+?\s+\d+)\s+([0-9a-f]+)\s+(.*?)\s+\((.*)\)$/.exec(line.trim()) ?? []
    return thread ? [{ thread, at: parseInt(ip!, 16), name: name!, file: file!.split("/").at(-1)! }] : []
  })
  const threads = Map.groupBy(samples, ({ thread }) => thread)
  const [thread, own] = Array.from(threads).toSorted((a, b) => b[1].length - a[1].length)[0] ?? ["none", []]
  // The newest code at an address is the last in the list.
  const nameOf = ({ at, name, file }: (typeof samples)[number]): string => names.findLast(({ from, to }) => at >= from && at < to)?.name ?? (name === "[unknown]" ? file : `${name} in ${file}`)
  const found = Array.from(Map.groupBy(own, nameOf), ([name, all]) => ({ name, share: all.length / own.length }))
  console.log(`${thread}, ${own.length} samples`)
  for (const { name, share } of found.toSorted((a, b) => b.share - a.share).slice(0, LINES)) console.log(`${(share * 100).toFixed(1).padStart(6)}% ${name.slice(0, 150)}`)
}
for (const name of cases.length > 0 ? cases : ["stat", "stat-many", "open-close", "dup-close", "mask-set"]) {
  const { out: first } = await lab.call<Result>("sh", `core cost ${CALLS} 3 ${name}`)
  const ns = Number(first.trim().split("\n")[0]!.split(" ")[3])
  const running = lab.call<Result>("sh", `core cost ${CALLS} ${Math.ceil((RUN_S * 1e9) / (ns * CALLS))} ${name}`)
  await Bun.sleep(1500)
  const pid = await busiest()
  seen.add(pid)
  await Bun.spawn(["perf", "record", "-q", "-F", "2000", "-e", "cycles:u", "-k", "mono", "-p", pid, "-o", `${home}/data`, "--", "sleep", String(RECORD_S)], { stdout: "ignore", stderr: "inherit" }).exited
  // Chromium writes a plain map, which needs nothing more.
  if (engine !== "chromium") await Bun.spawn(["perf", "inject", "--jit", "-i", `${home}/data`, "-o", `${home}/named`], { cwd: home, stdout: "ignore", stderr: "inherit" }).exited
  const lines = (await text(["perf", "script", "-i", engine === "chromium" ? `${home}/data` : `${home}/named`, "-F", "tid,comm,ip,sym,dso"])).trim().split("\n")
  const { out } = await running
  console.log(`\n${engine} ${version} ${out.trim().split("\n")[0]!.split(" ").slice(0, 8).join(" ")}`)
  show(lines, engine === "chromium" ? await namesOf(pid) : [])
}
await lab.close()
// Chromium's maps have no place of their own. Only those of the processes that were looked at go.
for (const pid of seen) await rm(`/tmp/perf-${pid}.map`, { force: true })
await rm(home, { recursive: true, force: true })
