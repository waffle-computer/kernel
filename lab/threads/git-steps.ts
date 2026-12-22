/** Where the time of the scoreboard's `git` row goes: each command on its own, and what the last and a very slow one did. Usage: git-steps.ts ENGINE [memory|opfs] [ROUNDS] [BOOT-JSON] */
import { loadavg } from "node:os"
import { openLab } from "../combined/browsers.ts"
import type { Engine } from "../home/browsers.ts"

const [engine = "chromium", storage = "memory", rounds = "8", boot = "{}"] = process.argv.slice(2) as [Engine, string?, string?, string?]
const ENV = "export GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0"
const STEPS: readonly (readonly [name: string, script: string])[] = [
  ["copy", "rm -rf g; cp -r tree g"],
  ["version", "git --version"],
  ["init", "git init -q"],
  ["config", "git config user.name b"],
  ["config 2", "git config user.email b@example.com"],
  ["add", "git add ."],
  ["write-tree", "git write-tree"],
  ["commit", "git commit -q -m init"],
  ["maintenance", "git maintenance run --auto --quiet"],
  ["status", "git status --short"],
  ["log", "git log -1 --oneline"],
  ["rg", "rg -o WAFFLE_NEEDLE_ ../tree"],
  ["all", "rm -rf .git; git init -q && git config user.name b && git config user.email b@example.com && git add . && git commit -q -m init && git status --short >../o && git log -1 --oneline >../o1"],
]
const lab = await openLab(engine)
await lab.call("boot", { workers: 4, warm: 4, host: { spread: "busy" }, ...(storage === "opfs" ? { volume: "git-steps" } : {}), ...JSON.parse(boot) })
const line = `${"some text that a file could have ".repeat(12)}\n`
for (let i = 0; i < 200; i++) await lab.call("put", `/work/tree/d${i % 10}/file${i}.txt`, Array.from(new TextEncoder().encode(`${i} WAFFLE_NEEDLE_${i}\n${line.repeat(1 + (i % 9))}`)))
const times = new Map<string, number[]>()
const work = new Map<string, string[]>()
type Numbers = Record<string, number>
for (let round = 0; round < Number(rounds); round++) {
  for (const [name, script] of STEPS) {
    const [counters, disk] = [await lab.call<Numbers>("counters"), await lab.call<Numbers>("disk")]
    const { status, err, ms } = await lab.call<{ status: number; err: string; ms: number }>("sh", `${ENV}; ${name === "copy" ? "" : "cd g; "}${script}`)
    if (status !== 0) throw new Error(`${name}: ${status} ${err}`)
    times.set(name, (times.get(name) ?? []).concat(ms))
    const [after, diskAfter] = [await lab.call<Numbers>("counters"), await lab.call<Numbers>("disk")]
    const changes = (a: Numbers, b: Numbers): string => Object.keys(b).flatMap((key) => (b[key] === a[key] ? [] : [`${key} ${b[key]! - a[key]!}`])).join(" ")
    work.set(name, (work.get(name) ?? []).concat(`${changes(counters, after)} | ${changes(disk, diskAfter)}`))
  }
}
const at = (list: readonly number[], share: number): string => (list.toSorted((a, b) => a - b)[Math.min(list.length - 1, Math.floor(list.length * share))] ?? NaN).toFixed(1)
console.log(engine, lab.version, storage, boot, `load ${loadavg()[0]!.toFixed(1)}; ms: first, median, p95 of ${Number(rounds) - 1}`)
const OUTLIER = 5
for (const [name, list] of times) {
  const done = work.get(name)!
  console.log(name.padEnd(12), list[0]!.toFixed(1), at(list.slice(1), 0.5), at(list.slice(1), 0.95), "|", done.at(-1))
  const slowest = Math.max(...list.slice(1))
  if (slowest > OUTLIER * Number(at(list.slice(1), 0.5))) console.log(`  the slowest, ${slowest.toFixed(1)}: ${done[list.lastIndexOf(slowest)]}`)
}
console.log("shared memories, MiB:", JSON.stringify(await lab.call("sharedMemories")))
console.log(JSON.stringify(await lab.call("pageAudit")))
await lab.close()
