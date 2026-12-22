/**
 * Times the prototype and main in turns, in one session. Usage: compare.ts ENGINE PART [ROUNDS]. Parts: idle-keys, busy-keys,
 * commands, waits, sockets, streams. Prints a line of JSON for each measurement and then a table.
 * WORKERS=1,4,own says how many Workers the prototype has in each turn. With `own`, each program has one that stops while it waits.
 */
import { loadavg } from "node:os"
import { openLab, type Engine } from "../../combined/browsers.ts"
import { GUEST_NAMES } from "../../combined/guest-names.ts"
import { Wait } from "../../combined/host.ts"
import { ADDED_GUESTS } from "../../combined/places.ts"
import type { KeyPlan, KeyTimes } from "../measures.ts"
import { PROMPT } from "../talk.ts"
import { openMain } from "./main.ts"

interface Side {
  readonly name: string
  call<T>(op: string, ...args: unknown[]): Promise<T>
}
/** Answers its numbers by name, in the unit of the part. */
type Part = (side: Side) => Promise<Record<string, readonly number[]>>
const SHOW_CURSOR = "\x1b[?25h"
const DASH = ["/usr/bin/dash", "-i"]
const BASH = ["/usr/bin/bash", "--norc", "--noprofile", "-i"]
const KEYS = Number(process.env.KEYS ?? 40)
const spin = (count: number): string => `${"/usr/bin/term spin 6000 & ".repeat(count)}wait`

async function keys(side: Side, what: string, plan: Omit<KeyPlan, "keys">): Promise<Record<string, readonly number[]>> {
  const { echo, drawn } = await side.call<KeyTimes>("keys", { ...plan, keys: KEYS })
  return { [`${what}: echo ms`]: echo, [`${what}: drawn ms`]: drawn }
}
const shells = async (side: Side, how: string, more: Partial<KeyPlan>): Promise<Record<string, readonly number[]>> => ({
  ...(await keys(side, `dash${how}`, { argv: DASH, ready: PROMPT, shows: "$", ...more })),
  ...(await keys(side, `bash${how}`, { argv: BASH, ready: PROMPT, shows: "$", ...more })),
  ...(await keys(side, `raw program${how}`, { argv: ["/usr/bin/term", "keys"], ready: "ready", shows: "<#>", ...more })),
  // It draws the whole screen for every key, and shows the cursor last.
  ...(await keys(side, `editor${how}`, { argv: ["/usr/bin/kilo", "/tmp/note"], ready: SHOW_CURSOR, shows: SHOW_CURSOR, ...more })),
})
/** The numbers that a program prints, by the text before them. */
async function printed(side: Side, scripts: readonly string[]): Promise<Record<string, readonly number[]>> {
  const found: Record<string, number[]> = {}
  for (const script of scripts) {
    const text = await side.call<string>("script", script)
    const [, what, number, unit] = /^(.*): ([\d.]+) (us|MB\/s)/m.exec(text) ?? []
    if (!what) console.log(side.name, script, "printed", JSON.stringify(text))
    else (found[`${what.replace(/ a (round trip)/, " $1")} ${unit}`] ??= []).push(Number(number))
  }
  return found
}
const KINDS = ["pipe", "unix", "tcp", "udp"]
/** From Enter to the next prompt. The first is the shell's own, the others are programs. */
const LINES = ["echo hi", "/usr/bin/echo hi", "ls / | cat"]
async function commands(side: Side): Promise<Record<string, readonly number[]>> {
  const found: Record<string, readonly number[]> = {}
  for (const [shell, argv] of [["dash", DASH], ["bash", BASH]] as const)
    for (const line of LINES) found[`${shell}: ${line.replaceAll("|", "to")} ms`] = await side.call<number[]>("commands", argv, line, 20)
  return found
}
const PARTS: Readonly<Record<string, Part>> = {
  "idle-keys": async (side) => ({
    ...(await shells(side, "", {})),
    "no program, at once: drawn ms": await side.call<number[]>("frames", KEYS, 0),
    "no program, after 0.5 ms: drawn ms": await side.call<number[]>("frames", KEYS, 0.5),
  }),
  "busy-keys": async (side) => ({ ...(await shells(side, ", 1 computes", { load: spin(1) })), ...(await shells(side, ", 4 compute", { load: spin(4) })) }),
  commands,
  waits: (side) => printed(side, [
    "/usr/bin/wait sleepers 0 2000", "/usr/bin/wait sleepers 12 2000", "/usr/bin/wait circle 8 200 read", "/usr/bin/wait circle 8 200 poll", "/usr/bin/wait circle 8 200 epoll",
    "/usr/bin/wait many 4 2000 poll", "/usr/bin/wait many 50 2000 poll", "/usr/bin/wait many 4 2000 epoll", "/usr/bin/wait many 50 2000 epoll",
  ]),
  sockets: (side) => printed(side, KINDS.map((kind) => `net trips ${kind} 2000 1`).concat("net trips tcp 1000 4096", "net connections 300")),
  streams: (side) => printed(side, KINDS.slice(0, 3).flatMap((kind) => [`net stream ${kind} 100 65536`, `net stream ${kind} 20 1024`])),
}
const at = (sorted: readonly number[], part: number): number => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * part))]!

const [engine, part, rounds = "3"] = process.argv.slice(2) as [Engine, string, string?]
const run = PARTS[part]
if (!run) throw new Error(`no such part: ${part}`)
const lab = await openLab(engine, { entries: `${import.meta.dir}/..` })
const main = await openMain(engine)
const OWN = { workers: 20, warm: 12, wait: Wait.PARK }
const turns = (process.env.WORKERS ?? "1,4").split(",").map((count) => {
  if (count === "own") return { name: "prototype, own Workers", options: OWN }
  const workers = Number(count)
  return { name: `prototype, ${workers} Worker${workers > 1 ? "s" : ""}`, options: { workers, warm: workers } }
})
const guests = GUEST_NAMES.concat(ADDED_GUESTS)
const all = new Map<string, Map<string, number[]>>()
try {
  console.log(JSON.stringify({ engine, part, rounds, version: lab.version, main: main.version, load: loadavg() }))
  await main.call("boot")
  for (let round = 0; round < Number(rounds); round++) {
    for (const { name, options } of turns) {
      await lab.call("boot", { ...options, guests })
      // Files that every later command finds loaded, as on main.
      await lab.call("script", "echo | cat; term size 0")
      await measure({ name, call: lab.call })
    }
    await measure({ name: "main", call: main.call })
  }
  const names = Array.from(all.keys())
  console.log(`\n${engine}, median (95 of 100 below), load ${loadavg()[0]!.toFixed(1)}\n| | ${names.join(" | ")} |\n|---|${"---:|".repeat(names.length)}`)
  for (const what of all.get("main")!.keys()) {
    const cells = names.map((name) => {
      const sorted = (all.get(name)!.get(what) ?? []).toSorted((a, b) => a - b)
      return sorted.length === 0 ? "" : `${at(sorted, 0.5).toFixed(2)} (${at(sorted, 0.95).toFixed(2)})`
    })
    console.log(`| ${what} | ${cells.join(" | ")} |`)
  }
} finally {
  await lab.close()
  await main.close()
}
process.exit(0)

async function measure(side: Side): Promise<void> {
  const numbers = await run!(side).catch((error: unknown) => {
    console.log(side.name, "failed:", String(error))
    return {}
  })
  console.log(JSON.stringify({ side: side.name, numbers }))
  const known = all.get(side.name) ?? new Map<string, number[]>()
  all.set(side.name, known)
  for (const [what, values] of Object.entries(numbers)) known.set(what, (known.get(what) ?? []).concat(values))
}
