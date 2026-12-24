import { join } from "node:path"
import { parseArgs } from "node:util"
import type { RunReport } from "../../engine.ts"
import { type SearchName, searches, tryOrders } from "./orders.ts"

/**
 * `bun try-orders.ts [--part I/N] [--seconds S] [--mutant NAME] [NAME …]`: all orders of these searches, or of all. With
 * `--part` it takes every Nth of them, so that several processes can share the list. It ends at the first one that is wrong,
 * and also fails when it has not come to what a search is made for.
 */
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    part: { type: "string", default: "0/1" },
    seconds: { type: "string", default: "Infinity" },
    mutant: { type: "string" },
    out: { type: "string", default: join(import.meta.dir, "..", "..", "failures") },
  },
})
const NAMES = Object.keys(searches) as readonly SearchName[]
function searchNamed(name: string): SearchName {
  const found = NAMES.find((known) => known === name)
  if (found) return found
  throw new Error(`No search ${name}, only: ${NAMES.join(", ")}`)
}
function share(): readonly SearchName[] {
  const [part = NaN, parts = NaN] = values.part.split("/").map(Number)
  if (!(part >= 0 && part < parts)) throw new Error(`Not a part like 0/4: ${values.part}`)
  const chosen = positionals.length > 0 ? positionals.map(searchNamed) : NAMES
  return chosen.filter((_, i) => i % parts === part)
}
async function show(name: string, { violation, lines }: RunReport): Promise<void> {
  const path = join(values.out, `lock-turns-${name}.jsonl`)
  await Bun.write(path, `${lines.join("\n")}\n`)
  console.log(`  ${name} fails ${violation!.property}: ${violation!.cause}`)
  console.log(`    ${violation!.detail}`)
  console.log(`    bun run sim --trace ${path}`)
}
/** True when it has looked, and nothing was wrong. */
async function isRight(name: SearchName, seconds: number): Promise<boolean> {
  const { runs, isWhole, failure, missing } = await tryOrders(name, {
    mutant: values.mutant,
    seconds,
  })
  if (failure) await show(name, failure)
  if (failure) return false
  console.log(`  ${name}: ${runs} orders${isWhole ? "" : ", and not all of them"}`)
  if (!isWhole) return runs > 0
  if (missing.length > 0) console.log(`  ${name} never came to ${missing.join(", ")}`)
  return missing.length === 0
}

const seconds = Number(values.seconds)
if (!(seconds > 0)) throw new Error(`Not a number of seconds: ${values.seconds}`)
const until = performance.now() + seconds * 1000
const names = share()
for (const [i, name] of names.entries()) {
  // What is left of the time is for all that are left.
  const left = (until - performance.now()) / 1000 / (names.length - i)
  if (await isRight(name, left)) continue
  process.exitCode = 1
  break
}
