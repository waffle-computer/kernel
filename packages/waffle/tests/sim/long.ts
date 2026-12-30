import { join } from "node:path"
import { parseArgs } from "node:util"
import { diskParts } from "./disk/long.ts"
import { endOnSignals, parseJobs, parseSeed, type Seed } from "./engine.ts"
import { lockParts } from "./lock/long.ts"
import { type Part, runParts, seedsOf } from "./long-run.ts"
import { partParts } from "./parts/long.ts"
import { rustParts } from "./rust/long.ts"
import { tabsSuite } from "./tabs/suite.ts"

const USAGE = `Usage: bun run sim:long [options]

  --seed SEED       the first seed (default: from the hash of the commit)
  --jobs N          share every part between N processes (default 4)
  --only NAME,…     only these parts, or all that have such a word in their names. Those with the core in Rust need
                    its compiler, so they run only with their whole names or "in-rust"
  --seconds S       go to the next part after S seconds (default: when it is done)
  --list            print the names of all parts
  --out DIR         where the traces of failures go`

/** A few minutes for one process. */
const TABS_SEEDS = 20_000
const parts: readonly Part[] = [seedsOf(tabsSuite, TABS_SEEDS)].concat(
  lockParts,
  partParts,
  diskParts,
)
const all: readonly Part[] = parts.concat(rustParts)
const IN_RUST = "in-rust"
/** A whole name is that part alone. */
function partsFor(word: string): readonly Part[] {
  const named = all.filter(({ name }) => name === word)
  const others = word === IN_RUST ? rustParts : parts.filter(({ name }) => name.includes(word))
  const found = named.length > 0 ? named : others
  if (word === "" || found.length === 0) throw new Error(`No part has "${word}" in its name`)
  return found
}
function chosenParts(only: string | undefined): readonly Part[] {
  if (only === undefined) return parts
  const wanted = only.split(",").flatMap(partsFor)
  return all.filter((part) => wanted.includes(part))
}
function parseSeconds(text: string): number {
  const seconds = Number(text)
  if (seconds > 0) return seconds
  throw new Error(`Not a number of seconds: ${text}`)
}

/** As many digits of a hash as fit into a seed, with room to count on. */
const SEED_DIGITS = 15
/** A new commit gets new seeds, and the same one the same again. */
async function seedOfCommit(): Promise<Seed> {
  const commit = await Bun.$`git rev-parse HEAD`
    .cwd(import.meta.dir)
    .nothrow()
    .quiet()
    .text()
  if (commit === "") throw new Error("This is no git checkout, so say which seed to begin with")
  return parseSeed(`0x${commit.slice(0, SEED_DIGITS)}`)
}

async function main(): Promise<boolean> {
  const { values } = parseArgs({
    options: {
      seed: { type: "string" },
      jobs: { type: "string", default: "4" },
      only: { type: "string" },
      seconds: { type: "string", default: "Infinity" },
      list: { type: "boolean", default: false },
      out: { type: "string", default: join(import.meta.dir, "failures") },
      help: { type: "boolean", default: false },
    },
  })
  const chosen = chosenParts(values.only)
  if (values.help) console.log(USAGE)
  else if (values.list) console.log(chosen.map(({ name }) => name).join("\n"))
  if (values.help || values.list) return true
  const [jobs, seconds] = [parseJobs(values.jobs), parseSeconds(values.seconds)]
  const seed = values.seed === undefined ? await seedOfCommit() : parseSeed(values.seed)
  return runParts(chosen, { seed, jobs, seconds, out: values.out })
}

endOnSignals()
if (!(await main())) process.exitCode = 1
