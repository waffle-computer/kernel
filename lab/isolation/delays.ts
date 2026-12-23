/**
 * How long a key takes from the page to a program and back, beside programs that keep the Worker or the lock busy.
 * Usage: bun delays.ts ENGINE PLACES [HOG...]. PLACES is a list with commas: `same` for one Worker, `other` for two,
 * `crowd` for four Workers with a hog each beside the terminal's, and `main` for today's kernel. They take turns, hog by hog.
 * DELAYS_BUILDS names directories of `freeze.ts`, with commas. Each place is then measured with each of them.
 */
import { mkdtemp, rm } from "node:fs/promises"
import { basename } from "node:path"
import { type Engine, openLab } from "../combined/browsers.ts"
import { SCRATCH } from "../combined/places.ts"
import { load } from "../home/browsers.ts"
import { buildBrowserBundle } from "../home/scoreboard/lib/waffle-bundle.ts"
import { build, openSite, System } from "../programs/site.ts"
import { HOG_PROGRAMS, type HogProgram } from "./hog-programs.ts"
import { summary, typing, Way } from "./keys.ts"

enum Place {
  SAME = "same",
  OTHER = "other",
  CROWD = "crowd",
  MAIN = "main",
}
const [engine = "chromium", places = Place.SAME, ...wanted] = process.argv.slice(2) as [Engine, string, ...string[]]
const HOG_WORKERS: Readonly<Record<Place, number>> = { [Place.SAME]: 0, [Place.OTHER]: 1, [Place.CROWD]: 4, [Place.MAIN]: 0 }
/** 256 MiB. The files of the hogs have to fit, also while a new page takes the place of an old one. */
const STORE_PAGES = 65_536
const optionsOf = (place: Place) => ({ workers: HOG_WORKERS[place] + 1, warm: HOG_WORKERS[place] + 1, pages: STORE_PAGES, host: { spread: "none" } })
const REST_MS = 400
const LONGEST_MS = 20_000
const BUILDS = process.env.DELAYS_BUILDS?.split(",") ?? [undefined]
const MAIN_ROOT = process.env.MAIN_ROOT ?? `${import.meta.dir}/../../packages/waffle`

/** A page with one of the kernels. */
interface Side {
  readonly version: string
  call<T>(op: string, ...args: unknown[]): Promise<T>
  evaluate<T>(work: string): Promise<T>
  /** Also when a Worker of it never gives way. */
  end(): Promise<void>
}
let mainDist: string | undefined
async function buildMain(): Promise<string> {
  if (mainDist) return mainDist
  mainDist = await mkdtemp(`${SCRATCH}/md-`)
  await build(mainDist, MAIN_ROOT)
  await Bun.write(`${mainDist}/main/page.js`, await buildBrowserBundle(`${import.meta.dir}/main-delays-page.ts`, MAIN_ROOT))
  return mainDist
}
async function open(place: Place, frozen?: string): Promise<Side> {
  if (place === Place.MAIN) {
    const site = await openSite(engine, System.MAIN, await buildMain())
    return { version: site.version, call: site.call, evaluate: (work) => site.page.evaluate(work as string), end: site.close }
  }
  const lab = await openLab(engine, frozen ? { dist: `${frozen}/dist`, programs: `${frozen}/programs` } : undefined)
  return { version: lab.version, call: (op, ...args) => lab.call(op, ...args), evaluate: (work) => lab.run(work as never), end: async () => {
    await lab.crash()
    await lab.close()
  } }
}

async function measure(side: Side, place: Place, { program, script = "/work/h", before }: HogProgram): Promise<readonly string[]> {
  await side.call("boot", optionsOf(place))
  if (program) await side.evaluate(`globalThis.lab("put", "/work/h", Uint8Array.from(atob("${Buffer.from(program).toString("base64")}"), (c) => c.charCodeAt(0)), 0o755)`)
  if (before) {
    const { status, err } = await side.call<{ status: number; err: string }>("sh", before)
    if (status !== 0) throw new Error(err)
  }
  await side.call("echoStart")
  if (HOG_WORKERS[place] === 0) await side.call("hogStart", script)
  for (let number = 1; number <= HOG_WORKERS[place]; number++) await side.call("on", number, "hogStart", script)
  await Bun.sleep(REST_MS)
  const ways = place === Place.MAIN ? { "through its own interface": Way.MESSAGES } : { "through the tables": Way.TABLES, "through messages": Way.MESSAGES }
  const lines: string[] = []
  for (const [name, way] of Object.entries(ways)) lines.push(`${name} | ${summary(await side.evaluate<number[]>(typing(way)))}`)
  return lines
}
async function row(name: string, place: Place, hog: HogProgram, frozen?: string): Promise<string> {
  const side = await open(place, frozen)
  const result = await Promise.race([measure(side, place, hog).catch((error: unknown) => String(error).slice(0, 300)), Bun.sleep(LONGEST_MS)])
  await side.end()
  const head = `${engine} ${side.version} | ${name} | ${place}${frozen ? ` ${basename(frozen)}` : ""}`
  if (typeof result !== "object") return `${head} | ${result ?? `nothing for ${LONGEST_MS / 1000} s`}`
  return result.map((line) => `${head} | ${line}`).join("\n")
}

console.log(`load ${load()}`)
for (const [name, hog] of Object.entries(HOG_PROGRAMS)) {
  if (wanted.length > 0 && !wanted.includes(name)) continue
  for (const place of places.split(",") as Place[]) for (const frozen of BUILDS) console.log(await row(name, place, hog, frozen))
}
console.log(`load ${load()}`)
if (mainDist) await rm(mainDist, { recursive: true, force: true })
process.exit(0)
