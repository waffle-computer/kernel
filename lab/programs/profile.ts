/**
 * Where the time of a script goes, in Chromium. Usage: bun profile.ts new|main memory|opfs COUNT ID|SCRIPT [OUT.json]
 * The script runs a few times first. The sampler covers every thread. Prints milliseconds per run by function.
 */
import { type Ran, Storage } from "./machine.ts"
import { openSite, type System } from "./site.ts"
import { ALL } from "./works.ts"

interface Node { readonly id: number; readonly parent?: number; readonly callFrame: { readonly functionName: string; readonly url?: string; readonly lineNumber?: number; readonly codeType?: string } }
interface TraceEvent { readonly name: string; readonly pid: number; readonly tid: number; readonly id?: string; readonly args: { readonly name?: string; readonly data?: { readonly cpuProfile?: { readonly nodes?: Node[]; readonly samples?: number[] }; readonly timeDeltas?: number[] } } }
const SHOWN = 45
const [system, storage, count, what, out] = process.argv.slice(2) as [System, string, string, string, string?]
const work = ALL().find(({ id }) => id === what) ?? { id: "own", shell: "dash" as const, script: what, before: "", python: what.includes("python") }
const site = await openSite("chromium", system)
await site.call("boot", { storage: storage === "memory" ? Storage.MEMORY : Storage.OPFS })
await site.call("works")
if (work.python) await site.call("python")
const run = (n: number): Promise<Ran[]> => site.call<Ran[]>("times", work.script, work.shell, n, work.before ?? "", 60_000)
await run(3)
const session = await site.page.context().browser()!.newBrowserCDPSession()
const events: TraceEvent[] = []
session.on("Tracing.dataCollected", ({ value }) => void events.push(...(value as unknown as TraceEvent[])))
const done = new Promise((resolve) => session.once("Tracing.tracingComplete", resolve))
await session.send("Tracing.start", { traceConfig: { includedCategories: ["disabled-by-default-v8.cpu_profiler", "disabled-by-default-v8.cpu_profiler.hires"] }, transferMode: "ReportEvents" })
const runs = await run(Number(count))
await session.send("Tracing.end")
await done
await site.close()
if (out) await Bun.write(out, JSON.stringify(events))

const threads = new Map<string, string>()
for (const { name, pid, tid, args } of events) if (name === "thread_name") threads.set(`${pid}:${tid}`, args.name!)
const nodes = new Map<string, Node>()
const self = new Map<string, number>()
const perThread = new Map<string, number>()
for (const event of events) {
  if (event.name !== "ProfileChunk") continue
  const key = `${event.pid}:${event.id}`
  const { cpuProfile, timeDeltas = [] } = event.args.data!
  for (const node of cpuProfile?.nodes ?? []) nodes.set(`${key}:${node.id}`, node)
  for (const [i, sample] of (cpuProfile?.samples ?? []).entries()) {
    const { functionName, url = "", lineNumber } = nodes.get(`${key}:${sample}`)!.callFrame
    if (functionName === "(idle)") continue
    const name = `${functionName || "(anonymous)"} ${url.replace(/^http:..127.0.0.1:\d+/, "").slice(-40)}${url.endsWith("js") ? `:${(lineNumber ?? 0) + 1}` : ""}`
    self.set(name, (self.get(name) ?? 0) + timeDeltas[i]! / 1000)
    perThread.set(key, (perThread.get(key) ?? 0) + timeDeltas[i]! / 1000)
  }
}
const each = Number(count)
console.log(system, storage, work.id, "ms per run", runs.map(({ ms }) => ms.toFixed(1)).join(" "))
console.log("busy threads, ms per run:", Array.from(perThread.values()).toSorted((a, b) => b - a).slice(0, 8).map((ms) => (ms / each).toFixed(1)).join(" "))
for (const [name, ms] of Array.from(self).toSorted((a, b) => b[1] - a[1]).slice(0, SHOWN)) console.log((ms / each).toFixed(2).padStart(8), name)
