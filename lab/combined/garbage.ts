/**
 * What a command leaves for the garbage collector. Usage: bun garbage.ts bun|chromium [COUNT] [COMMAND]
 * `bun` has the engine of WebKit and says which kinds of objects there are. Chromium says which functions made them.
 */
import { heapStats } from "bun:jsc"
import { openLab } from "./browsers.ts"
import { boot } from "./check.ts"
import { sh } from "./driver.ts"

const [engine = "bun", count = "200", command = "clear"] = process.argv.slice(2)
const commands = Number(count)
const LINES = 45
const WARM = 1500
/** One object in so many bytes is looked at. */
const EVERY_BYTES = 256
const loop = (times: number): string => `i=0; while [ $i -lt ${times} ]; do ${command} >/dev/null; i=$((i+1)); done`

/** Largest first, each divided by the number of commands. */
function show(what: string, each: ReadonlyMap<string, number>, digits: number): void {
  const all = Array.from(each).filter(([, n]) => n > 0).toSorted((a, b) => b[1] - a[1])
  const per = (n: number): string => (n / commands).toFixed(digits).padStart(9)
  console.log(`${what} for each \`${command}\`, ${commands} of them`)
  console.log(per(all.reduce((sum, [, n]) => sum + n, 0)), "in all")
  for (const [name, n] of all.slice(0, LINES)) console.log(per(n), name)
}

async function inBun(): Promise<void> {
  const host = await boot()
  await sh(host, loop(WARM))
  // The shell and the loop are started and ended once here too, so that only the commands are left.
  await sh(host, loop(1))
  Bun.gc(true)
  const before = heapStats()
  await sh(host, loop(1))
  const empty = heapStats()
  await sh(host, loop(commands + 1))
  const after = heapStats()
  const more = (from: Record<string, number>, to: Record<string, number>, name: string): number => (to[name] ?? 0) - (from[name] ?? 0)
  const kinds = Object.keys(after.objectTypeCounts)
  const once = new Map(kinds.map((name) => [name, more(before.objectTypeCounts, empty.objectTypeCounts, name)]))
  show("objects", new Map(kinds.map((name) => [name, more(empty.objectTypeCounts, after.objectTypeCounts, name) - once.get(name)!])), 2)
  const bytes = (key: "heapSize" | "extraMemorySize"): number => after[key] - empty[key] - (empty[key] - before[key])
  console.log("bytes for each:", Math.round(bytes("heapSize") / commands), "in the heap,", Math.round(bytes("extraMemorySize") / commands), "beside it")
  process.exit(0)
}

interface Made { readonly callFrame: { readonly functionName: string; readonly url: string; readonly lineNumber: number }; readonly selfSize: number; readonly children?: readonly Made[] }
async function inChromium(): Promise<void> {
  const lab = await openLab("chromium")
  await lab.call("boot", { workers: 1, warm: 1, host: { spread: "none" } })
  await lab.call("sh", loop(WARM))
  const tools = await lab.tools()
  const workers: string[] = []
  tools.on("Target.attachedToTarget", ({ sessionId }) => void workers.push(sessionId))
  await tools.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: false })
  let last = 0
  const answers = new Map<number, (result: { profile?: { head: Made } }) => void>()
  tools.on("Target.receivedMessageFromTarget", ({ message }) => {
    const { id, result } = JSON.parse(message)
    answers.get(id)?.(result)
  })
  const ask = (sessionId: string, method: string, params: object = {}): Promise<{ profile?: { head: Made } }> => {
    const id = ++last
    const answer = new Promise<{ profile?: { head: Made } }>((resolve) => answers.set(id, resolve))
    return tools.send("Target.sendMessageToTarget", { sessionId, message: JSON.stringify({ id, method, params }) }).then(() => answer)
  }
  const all = { samplingInterval: EVERY_BYTES, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true }
  await Promise.all(workers.map((worker) => ask(worker, "HeapProfiler.startSampling", all)))
  await lab.call("sh", loop(commands))
  const profiles = await Promise.all(workers.map((worker) => ask(worker, "HeapProfiler.stopSampling")))
  const made = new Map<string, number>()
  const add = ({ callFrame: { functionName, url, lineNumber }, selfSize, children = [] }: Made): void => {
    const name = `${functionName || "(no name)"} ${url.split("/").at(-1)}:${lineNumber + 1}`
    made.set(name, (made.get(name) ?? 0) + selfSize)
    for (const child of children) add(child)
  }
  for (const { profile } of profiles) if (profile) add(profile.head)
  show("bytes", made, 0)
  await lab.close()
}
await (engine === "bun" ? inBun() : inChromium())
