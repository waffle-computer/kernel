import { join } from "node:path"
import { parseArgs } from "node:util"
import type { RunReport } from "./engine.ts"
import type { Search } from "./lock/scripted.ts"
import { conclude, Outcome, outcomeOf, parseSeconds, parseShare, togetherOf } from "./outcome.ts"
import { rustSearches } from "./rust/suites.ts"

/**
 * `bun try-orders.ts [--part I/N] [--orders I/N] [--seconds S] [--mutant NAME] [NAME …]`: all orders of these searches, or of all
 * but those by name. Several processes can share the list: with `--part` each takes every Nth search, and with `--orders` every Nth
 * order of each search. It ends at the first one that is wrong, and also fails when it has not come to what a search is made for. With
 * `--orders` it only says that, because another process may have come to it.
 */
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    part: { type: "string", default: "0/1" },
    orders: { type: "string", default: "0/1" },
    seconds: { type: "string", default: "Infinity" },
    mutant: { type: "string" },
    out: { type: "string", default: join(import.meta.dir, "failures") },
  },
})
type Named = readonly [name: string, search: Search]
function named(name: string): Named {
  const search = rustSearches[name]
  if (search) return [name, search]
  throw new Error(`No search ${name}, only: ${Object.keys(rustSearches).join(", ")}`)
}
function share(): readonly Named[] {
  const [part, parts] = parseShare(values.part)
  const chosen = positionals.length > 0 ? positionals.map(named) : Object.entries(rustSearches)
  return chosen.filter((_, i) => i % parts === part)
}
async function show([name, { suite }]: Named, { violation, lines }: RunReport): Promise<void> {
  const path = join(values.out, `${suite}-${name}.jsonl`)
  await Bun.write(path, `${lines.join("\n")}\n`)
  console.log(`  ${name} fails ${violation!.property}: ${violation!.cause}`)
  console.log(`    ${violation!.detail}`)
  console.log(`    bun run sim --trace ${path}`)
}
async function outcomeWithin(one: Named, seconds: number): Promise<Outcome> {
  const [name, search] = one
  const { runs, isWhole, failure, missing } = await search.tryAll({
    mutant: values.mutant,
    seconds,
    share: orders,
  })
  if (failure) await show(one, failure)
  if (failure) return Outcome.FAILED
  console.log(`  ${name}: ${runs} orders${isWhole ? "" : ", and not all of them"}`)
  if (missing.length > 0) console.log(`  ${name} has not come to ${missing.join(", ")}`)
  // The rest of the list may still come to those.
  const hasMissed = isWhole && orders[1] === 1 && missing.length > 0
  const isRight = !hasMissed && (isWhole || runs > 0)
  return isRight ? outcomeOf(isWhole, seconds) : Outcome.FAILED
}

const orders = parseShare(values.orders)
const seconds = parseSeconds(values.seconds)
const until = performance.now() + seconds * 1000
const all = share()
const outcomes: Outcome[] = []
for (const [i, one] of all.entries()) {
  // What is left of the time is for all that are left.
  const left = (until - performance.now()) / 1000 / (all.length - i)
  const outcome = await outcomeWithin(one, left)
  outcomes.push(outcome)
  if (outcome === Outcome.FAILED) break
}
conclude(togetherOf(outcomes, seconds))
