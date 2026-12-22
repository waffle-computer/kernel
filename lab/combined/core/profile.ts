/**
 * Where the time of the five calls goes, function by function, with `perf` and the engines' own symbol maps.
 * Usage: bun profile.ts ENGINE VERSION [CASE...]. The cases are those of `core cost`.
 */
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import type { Result } from "../driver.ts"
import { type Engine, openLab } from "../browsers.ts"
import { SCRATCH } from "../places.ts"

const [engine, version, ...cases] = process.argv.slice(2) as [Engine, string, ...string[]]
const RECORD_S = 2
const LINES = 14
const seen = new Set<string>()
const home = await mkdtemp(`${SCRATCH}/prof-`)
/** Each engine tells `perf` about its code when asked. */
Object.assign(process.env, { JSC_useJITDump: "1", JSC_jitDumpDirectory: home, IONPERF: "func", PERF_SPEW_DIR: home, MOZ_DISABLE_CONTENT_SANDBOX: "1" })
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
for (const name of cases.length > 0 ? cases : ["stat", "stat-many", "open-close", "dup-close", "mask-set"]) {
  const running = lab.call<Result>("sh", `core cost 1000000 12 ${name}`)
  await Bun.sleep(1500)
  const pid = await busiest()
  seen.add(pid)
  await Bun.spawn(["perf", "record", "-q", "-F", "2000", "-e", "cycles:u", "-k", "mono", "-p", pid, "-o", `${home}/data`, "--", "sleep", String(RECORD_S)], { stdout: "ignore", stderr: "inherit" }).exited
  // Chromium writes a plain map, which needs nothing more.
  if (engine !== "chromium") await Bun.spawn(["perf", "inject", "--jit", "-i", `${home}/data`, "-o", `${home}/named`], { cwd: home, stdout: "ignore", stderr: "inherit" }).exited
  const report = await text(["perf", "report", "-i", engine === "chromium" ? `${home}/data` : `${home}/named`, "--stdio", "--no-children", "-s", "symbol", "-g", "none"])
  const { out } = await running
  console.log(`\n${engine} ${version} ${out.trim().split("\n")[0]}, process ${pid}: ${(await text(["ps", "-o", "args=", "-p", pid])).slice(0, 80).trim()}`)
  console.log(report.split("\n").filter((line) => /^\s+\d/.test(line)).slice(0, LINES).join("\n"))
}
await lab.close()
// Chromium's maps have no place of their own. Only those of the processes that were looked at go.
for (const pid of seen) await rm(`/tmp/perf-${pid}.map`, { force: true })
await rm(home, { recursive: true, force: true })
