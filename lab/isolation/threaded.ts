/**
 * Programs with a second thread that changes what their calls read, beside a neighbour. Nobody else may notice, and they must
 * never see bytes of another program. Usage: bun threaded.ts [CASE]. Exit status: how many cases did harm.
 */
import { apart } from "./apart.ts"
import { Neighbourhood } from "./neighbour.ts"
import { Second } from "./second-thread.ts"
import { optionsFor, secondThread } from "./second-thread-bun.ts"
import { LOOK, PREPARE, saysNames, THREADED } from "./threaded-cases.ts"

const LIMIT_MS = 60_000
const RUN_MS = 4000
const ROUNDS = 6
const CASES = [Second.AFTER_READS, Second.WORKER].flatMap((kind) => THREADED.map((each) => ({ ...each, name: `${each.name}, ${kind}`, kind })))

await apart(import.meta.path, CASES, async ({ program, kind }) => {
  const second = secondThread(kind, 1)
  const n = await Neighbourhood.open(optionsFor(second))
  await n.host.files.put("/work/h0", program, 0o755)
  const damage: string[] = []
  let status = "none"
  for (let round = 0; round < ROUNDS && damage.length === 0; round++) {
    await n.beside(PREPARE)
    await second.keepSecret(n.host)
    const { result, wrong } = await n.beside("/work/h0", RUN_MS)
    status = String(result?.status ?? "stopped")
    damage.push(...wrong, ...second.leaked(result?.out))
    const { result: looked } = await n.beside(LOOK)
    if (!looked || !saysNames(looked.out)) damage.push(`the files say ${JSON.stringify(looked?.out)}`)
  }
  second.end()
  console.error(`status ${status}`)
  return { ...(!second.hasTried && { found: "nothing changed a memory, so nothing was tried" }), damage }
}, LIMIT_MS)
