import { join } from "node:path"
import { parseArgs } from "node:util"
import { diskNote, diskParts } from "./disk/long.ts"
import { parseSeed, type Seed } from "./engine.ts"
import { type Part, runParts } from "./long-run.ts"

const USAGE = `Usage: bun run sim:long [options]

  --seed SEED       the first seed (default: from the hash of the commit)
  --jobs N          share every part between N processes (default 4)
  --only NAME,…     only these parts, or all that have such a word in their names
  --seconds S       go to the next part after S seconds (default: when it is done)
  --list            print the names of all parts
  --out DIR         where the traces of failures go`

const parts: readonly Part[] = diskParts
/** A whole name is that part alone. */
function partsFor(word: string): readonly Part[] {
  const named = parts.filter(({ name }) => name === word)
  return named.length > 0 ? named : parts.filter(({ name }) => name.includes(word))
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
      only: { type: "string", default: "" },
      seconds: { type: "string", default: "Infinity" },
      list: { type: "boolean", default: false },
      out: { type: "string", default: join(import.meta.dir, "failures") },
      help: { type: "boolean", default: false },
    },
  })
  const wanted = values.only.split(",").flatMap(partsFor)
  const chosen = parts.filter((part) => wanted.includes(part))
  if (values.help) console.log(USAGE)
  else if (values.list) console.log(chosen.map(({ name }) => name).join("\n"))
  if (values.help || values.list) return true
  if (chosen.length === 0) throw new Error(`No part has ${values.only} in its name`)
  console.log(diskNote)
  return runParts(chosen, {
    seed: values.seed === undefined ? await seedOfCommit() : parseSeed(values.seed),
    jobs: Number(values.jobs),
    seconds: Number(values.seconds),
    out: values.out,
  })
}

// Whoever stops this also stops the processes that it has started.
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => process.exit(1))
if (!(await main())) process.exitCode = 1
