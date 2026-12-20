import { buildFixtures } from "./build.js"
import { browsers, bunResults, DEFAULT_PTHREAD_ENGINES } from "./matrix.js"

const USAGE = "usage: bun runner.ts [--bun | [--no-bun] [--engines chromium,firefox,webkit]]"
const VALID_ENGINES = new Set<string>(DEFAULT_PTHREAD_ENGINES)

function parseEngines(raw: string): string[] {
  const list = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
  if (list.length === 0) throw new Error(USAGE)
  const seen = new Set<string>()
  for (const engine of list) {
    if (!VALID_ENGINES.has(engine) || seen.has(engine)) throw new Error(USAGE)
    seen.add(engine)
  }
  return list
}

export function parseRunnerArgs(argv: readonly string[]): {
  readonly runBun: boolean
  readonly browserEngines: readonly string[]
} {
  let runBun = true
  let bunOnly = false
  let browserEngines: readonly string[] | undefined
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!
    if (arg === "--bun") {
      bunOnly = true
      continue
    }
    if (arg === "--no-bun") {
      runBun = false
      continue
    }
    if (arg === "--engines") {
      const next = argv[++index]
      if (!next || browserEngines !== undefined) throw new Error(USAGE)
      browserEngines = parseEngines(next)
      continue
    }
    if (arg.startsWith("--engines=")) {
      if (browserEngines !== undefined) throw new Error(USAGE)
      browserEngines = parseEngines(arg.slice("--engines=".length))
      continue
    }
    throw new Error(USAGE)
  }
  if (bunOnly && (!runBun || browserEngines !== undefined)) throw new Error(USAGE)
  if (bunOnly) return { runBun: true, browserEngines: [] }
  const resolvedEngines = browserEngines ?? DEFAULT_PTHREAD_ENGINES
  if (!runBun && resolvedEngines.length === 0) throw new Error(USAGE)
  return { runBun, browserEngines: resolvedEngines }
}

async function main(): Promise<void> {
  const { runBun, browserEngines } = parseRunnerArgs(process.argv.slice(2))
  const fixtures = await buildFixtures()
  const runs: Promise<string[]>[] = []
  if (runBun) runs.push(bunResults(fixtures))
  if (browserEngines.length > 0) runs.push(browsers(fixtures, browserEngines))
  const settled = await Promise.allSettled(runs)
  const failures: string[] = []
  for (const outcome of settled) {
    if (outcome.status === "rejected") throw outcome.reason
    failures.push(...outcome.value)
  }
  if (failures.length) throw new Error(failures.join("\n"))
}

if (import.meta.main) await main()
