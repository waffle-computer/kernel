/**
 * Random programs beside a neighbour whose memory, pipes and files must stay as they are.
 * Usage: bun fuzz.ts FIRST COUNT [SECONDS [reads|worker]], the last for programs with a second thread, see `second-thread.ts`. Exit status: how many seeds did harm, at most 100. One seed again: bun fuzz.ts SEED 1.
 */
import { readdir, readFile } from "node:fs/promises"
import { GUESTS, PROGRAMS } from "../combined/places.ts"
import { randomProgram } from "./fuzz-program.ts"
import { type Import, importsOf } from "./module.ts"
import { Neighbourhood } from "./neighbour.ts"
import type { Second, SecondThread } from "./second-thread.ts"
import { optionsFor, secondThread } from "./second-thread-bun.ts"

const [first = 1, count = 200, seconds = 50] = process.argv.slice(2, 5).map(Number)
const second = process.argv[5] as Second | undefined
/** So often a program with a second thread makes its calls. */
const TURNS = 5
/** A new kernel after this many programs, so that what is found belongs to few of them. */
const PER_KERNEL = 25
const RUN_MS = 400
const MOST = 100

async function allImports(): Promise<Import[]> {
  const found = new Map<string, Import>()
  for (const folder of [PROGRAMS, GUESTS]) {
    for (const file of await readdir(folder)) {
      if (!file.endsWith(".wasm")) continue
      for (const each of importsOf(await readFile(`${folder}/${file}`))) found.set(`${each.module}.${each.name}`, each)
    }
  }
  return Array.from(found.values()).toSorted((a, b) => (`${a.module}.${a.name}` < `${b.module}.${b.name}` ? -1 : 1))
}

const imports = await allImports()
const end = performance.now() + seconds * 1000
const statuses = new Map<string, number>()
let bad = 0
let done = 0
let current = first
const standstill = setInterval(() => {
  // Nothing here runs while a program keeps the Worker, so this only fires when the kernel is stuck in another way.
  if (performance.now() > end + 30_000) {
    console.log(`WRONG seed ${current}: no progress`)
    process.exit(1)
  }
}, 1000)
let thread: SecondThread | undefined
async function open(seed: number): Promise<Neighbourhood> {
  thread?.end()
  thread = second && secondThread(second, seed)
  return Neighbourhood.open(thread && optionsFor(thread))
}
let n = await open(first)
for (let seed = first; seed < first + count && performance.now() < end; seed++, done++) {
  current = seed
  if (done > 0 && done % PER_KERNEL === 0) n = await open(seed)
  console.error(`seed ${seed}`)
  // The one before may have left a link there that leads nowhere, or a folder that its owner can't write to.
  n.host.files.actFor(0, 0)
  n.host.files.chmod(1, "/work", 0o755)
  n.host.files.unlink(1, "/work/r")
  await n.host.files.put("/work/r", randomProgram(seed, imports, thread && TURNS), 0o755)
  await thread?.keepSecret(n.host)
  const { result, wrong } = await n.beside("/work/r", RUN_MS)
  if (thread) wrong.push(...thread.leaked(result?.out))
  const status = result ? String(result.status) : "stopped"
  statuses.set(status, (statuses.get(status) ?? 0) + 1)
  if (wrong.length === 0) continue
  bad++
  console.log(`WRONG seed ${seed}, status ${status}`)
  for (const line of wrong.slice(0, 8)) console.log("     ", line.slice(0, 260))
  n = await open(seed)
}
if (thread && !thread.hasTried) throw new Error("nothing changed a memory, so nothing was tried")
thread?.end()
clearInterval(standstill)
console.log(`${done} programs from seed ${first}, ${imports.length} imports known, ${bad} did harm. How they ended:`, JSON.stringify(Object.fromEntries(statuses)))
process.exit(Math.min(bad, MOST))
