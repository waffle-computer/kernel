/**
 * Where the time of the five calls goes, function by function, with `perf` and the engines' own symbol maps.
 * Usage: bun profile.ts ENGINE VERSION [CASE...]. The cases are those of `core cost`.
 */
import { mkdtemp, rm } from "node:fs/promises"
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
const lab = await openLab(engine, false, engine === "chromium" ? ["--no-sandbox", "--js-flags=--perf-basic-prof --interpreted-frames-native-stack"] : [])
const boot = version === "rust" ? { core: version, guests: ["core"], host: { spread: "none" } } : { guests: ["core"], host: { spread: "none", five: version } }
await lab.call("boot", boot)
async function text(command: readonly string[]): Promise<string> {
  return new Response(Bun.spawn(command as string[], { stderr: "ignore" }).stdout).text()
}
/** Which process started which, as `ps` lists them. */
function isOurs(pid: string, parents: ReadonlyMap<string, string>): boolean {
  let at: string | undefined = pid
  while (at && at !== String(process.pid)) at = parents.get(at)
  return at !== undefined
}
/** The process of this browser that is busiest: the one whose Worker runs the program. Other jobs have browsers open too. */
async function busiest(): Promise<string> {
  const lines = (await text(["ps", "-eo", "pid,ppid,pcpu,args", "--sort=-pcpu"])).split("\n").map((line) => line.trim())
  const parents = new Map(lines.map((line) => line.split(/\s+/, 2) as [string, string]))
  const own = lines.find((line) => /chrome-headless-shell.*renderer|firefox.*-contentproc|WPEWebProcess|WebKitWebProcess/.test(line) && isOurs(line.split(/\s+/, 1)[0]!, parents))
  if (!own) throw new Error("no process of the engine")
  return own.split(/\s+/, 1)[0]!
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
  console.log(`\n${engine} ${version} ${out.trim().split("\n")[0]}`)
  console.log(report.split("\n").filter((line) => /^\s+\d/.test(line)).slice(0, LINES).join("\n"))
}
await lab.close()
// Chromium's maps have no place of their own. Only those of the processes that were looked at go.
for (const pid of seen) await rm(`/tmp/perf-${pid}.map`, { force: true })
await rm(home, { recursive: true, force: true })
