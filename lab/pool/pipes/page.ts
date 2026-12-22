// Pipelines and background jobs on many Workers against one Worker that runs every stage in turn.
import { ALONE, loop, PIPELINE, summary, System, type SystemOptions } from "../shell/page.ts"
import { ForkPlacement } from "../guest/worker-host.ts"

const HEAVY = "seq 1 100000 | sort -r | sha256sum"
const CASES = [
  { name: "tiny", script: PIPELINE, times: 25 },
  { name: "49 KB through two cats", script: "seq 1 10000 | cat | cat | wc -c", times: 5 },
  { name: "589 KB through two cats", script: "seq 1 100000 | cat | cat | wc -c", times: 2 },
  { name: "sort and hash", script: HEAVY, times: 1 },
  { name: "four stages that all compute", script: "seq 1 100000 | grep 1 | sort -r | sha256sum", times: 1 },
  // sha256sum writes its line in five pieces, which parallel jobs would mix. echo writes once.
  { name: "four sorts in the background", script: `for j in 1 2 3 4; do echo $(${HEAVY}) & done; wait`, times: 1 },
]
/** Three pools share one page here, and Chromium's 125 memories. */
const POOL = { workers: 20, givenMemory: true, keepMemories: 25, napMs: 100 }
const VARIANTS: Record<string, SystemOptions> = {
  "pool, home": { ...POOL, fork: ForkPlacement.Home },
  "pool, stay": { ...POOL, fork: ForkPlacement.Stay },
  "pool, auto": { ...POOL, fork: ForkPlacement.Auto },
  "one Worker": { ...ALONE, givenMemory: true },
}

;(globalThis as any).runBench = async ({ rounds = 11 }: { rounds?: number }) => {
  const systems = await Promise.all(Object.entries(VARIANTS).map(async ([name, options]) => ({ name, system: await System.start(options) })))
  const results = []
  for (const { name, script, times } of CASES) {
    const samples: Record<string, number[]> = Object.fromEntries(systems.map((entry) => [entry.name, []]))
    const outputs = new Set<string>()
    const body = times > 1 ? loop(times, script) : script
    for (let round = 0; round <= rounds; round++)
      for (const { name: variant, system } of systems) {
        const { ms, output, status, audit } = await system.shell(body)
        if (status !== 0 || audit.length > 0) throw new Error(`${variant} ${name}: ${status} ${audit.join()}`)
        outputs.add(output)
        if (round > 0) samples[variant]!.push(ms[0]! / times)
      }
    if (outputs.size !== 1) throw new Error(`${name}: outputs differ: ${JSON.stringify(Array.from(outputs)).slice(0, 300)}`)
    const ms = Object.fromEntries(Object.entries(samples).map(([variant, values]) => [variant, summary(values)]))
    results.push({ name, script, output: Array.from(outputs)[0]!.slice(0, 80), ms })
  }
  for (const { system } of systems) system.stop()
  return { cores: navigator.hardwareConcurrency, results }
}
