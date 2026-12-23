/**
 * `btop` on a screen, on the new kernel or on main, with a program beside it that computes.
 * Usage: bun btop.ts ENGINE new|main DIST OUT.json. The pages are those of `move/both.ts`, and the programs are in
 * `LAB_PROGRAMS`. OUT gets all that `btop` printed after each step, for `btop-screen.ts`.
 */
import type { Engine } from "../home/browsers.ts"
import { openSite, type System } from "../programs/site.ts"

const FILES = {
  "/etc/passwd": "root:x:0:0:root:/root:/bin/sh\nuser:x:1000:1000:user:/home/user:/bin/sh\n",
  // That of the released package.
  "/home/user/.config/btop/btop.conf": 'shown_boxes = "cpu proc"\nproc_mem_bytes = True\nshow_disks = False\nshow_cpu_freq = False\n',
}
/** One computes, one sleeps most of the time. */
const BESIDE = "dash -c 'while :; do :; done' & dash -c 'while :; do sleep 1; done' & wait"
interface Step {
  readonly name: string
  /** One key. `btop` takes what comes together as one. */
  readonly keys?: string
  readonly size?: readonly [rows: number, columns: number]
  /** How long somebody looks at it. */
  readonly ms: number
}
const STEPS: readonly Step[] = [
  { name: "start", ms: 7000 },
  { name: "sorted by the next column", keys: "\x1b[C", ms: 2500 },
  { name: "a larger window", size: [40, 120], ms: 4500 },
  { name: "the menu", keys: "m", ms: 1500 },
  { name: "back", keys: "\x1b", ms: 1000 },
  { name: "sorted as at the start", keys: "\x1b[D", ms: 2000 },
  { name: "the first one chosen", keys: "\x1b[B", ms: 700 },
  { name: "to be ended", keys: "t", ms: 1000 },
  { name: "it has ended", keys: "\r", ms: 4000 },
]
const PAGE_MS = 5_000
const END_MS = 8_000

const [engine, system, dist, out] = process.argv.slice(2) as [Engine, System, string, string]
const site = await openSite(engine, system, dist)
await site.page.evaluate("globalThis.waffleCopies = true")
await site.call("boot", { storage: "opfs", workers: Number(process.env.LAB_WORKERS ?? 4) })
for (const [path, text] of Object.entries(FILES)) await site.call("put", path, text)
await site.call("run", "mkdir -p /work", "dash")
/** Asks the page for one of its `terminals`. */
const at = <T>(what: string, ...args: unknown[]): Promise<T> => site.page.evaluate(`terminals.${what}(...${JSON.stringify(args)})`) as Promise<T>
const beside = await at<number>("open", ["/usr/bin/dash", "-c", BESIDE])
const btop = await at<number>("open", ["/usr/bin/btop", "--force-utf", "--update", "1000"])
const steps: { readonly name: string; readonly from: number; readonly size?: readonly [number, number] }[] = []
const began = async (name: string, size?: readonly [number, number]): Promise<void> => void steps.push({ name, from: (await at<string>("text", btop)).length, ...(size && { size }) })
for (const { name, keys, size, ms } of STEPS) {
  await began(name, size)
  if (size) await at("size", btop, ...size)
  if (keys) await at("type", btop, keys)
  await Bun.sleep(ms)
}
await began("the end")
await at("type", btop, "q")
const ended = await at("end", btop, END_MS)
const text = await at<string>("text", btop)
for (const index of [beside, btop]) await at("close", index)
await Bun.sleep(1000)
const state = await Promise.race([site.call("state"), Bun.sleep(PAGE_MS)])
await Bun.write(out, JSON.stringify({ engine, version: site.version, system, ended, steps, state, text }))
console.log(engine, system, "bytes", text.length, "ended", JSON.stringify(ended), JSON.stringify(state)?.slice(0, 300))
await Promise.race([site.close(), Bun.sleep(PAGE_MS)])
process.exit(0)
