/**
 * What the two looks at the stack cost each fork while a program has only its usual copies. With all copies in one file
 * there is nothing to look at. Both take turns in the same browser, each time in a new page.
 * Usage: bun fork-cost.ts ENGINE VARIANTS ROUNDS. It adds one line of JSON for each batch to the file in OUT.
 */
import { appendFileSync } from "node:fs"
import { loadavg } from "node:os"
import { type Engine, openLab } from "../combined/browsers.ts"
import type { Result } from "../combined/driver.ts"

const [engine, variants, rounds] = process.argv.slice(2) as [Engine, string, string]
const COUNT = 200
const BATCHES = 4
const BODIES = {
  none: ":", subshell: "(:)", substitution: "x=$(:)", command: "/usr/bin/clear >/dev/null",
  /** In a function that calls itself, so that the stack is long. */
  deep: "f 6",
} as const
const FUNCTION = "f() { if [ $1 -gt 0 ]; then f $(($1-1)); else (:); fi; }"
let kind = "whole"
const lab = await openLab(engine, {
  respond(path) {
    const [, program, rest] = /^\/programs\/(dash|bash)(\.fork|\.fork-rest)?\.wasm$/.exec(path) ?? []
    if (!program) return undefined
    if (rest === ".fork-rest") throw new Error("nothing here needs the second file")
    if (kind === "whole") return new Response(Bun.file(`${variants}/whole/${program}${rest ?? ""}.wasm`))
    return new Response(Bun.file(rest ? `${variants}/${program}/usual.wasm` : `${variants}/${program}.wasm`))
  },
})
const load = loadavg()[0]!.toFixed(1)
for (let round = 0; round < Number(rounds); round++) {
  for (const next of round % 2 === 0 ? ["whole", "usual"] : ["usual", "whole"]) {
    kind = next
    await lab.reload()
    await lab.call("boot", { workers: 1, host: { spread: "none" } })
    for (const program of ["dash", "bash"]) {
      for (let batch = 0; batch < BATCHES; batch++) {
        for (const [body, command] of Object.entries(BODIES)) {
          const script = `${FUNCTION}; i=0; while [ $i -lt ${COUNT} ]; do ${command}; i=$((i+1)); done; echo $i`
          const { out, ms } = await lab.call<Result>("sh", script, { argv: [`/usr/bin/${program}`, "-c", script] })
          if (out !== `${COUNT}\n`) throw new Error(`${program} ${body}: ${out}`)
          if (batch > 0) appendFileSync(process.env.OUT!, `${JSON.stringify({ engine, version: lab.version, load, kind, program, body, round, us: (ms * 1000) / COUNT })}\n`)
        }
      }
    }
  }
}
await lab.close()
process.exit(0)
