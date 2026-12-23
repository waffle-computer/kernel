/**
 * Programs with a second thread that changes what their calls read, beside a neighbour. Nobody else may notice, and they must
 * never see bytes of another program. Usage: bun threaded.ts [CASE]. Exit status: how many cases did harm.
 */
import { apart } from "./apart.ts"
import { Neighbourhood } from "./neighbour.ts"
import { Second, SecondThread } from "./second-thread.ts"
import { THREADED } from "./threaded-cases.ts"

const LIMIT_MS = 60_000
const RUN_MS = 4000
const ROUNDS = 6
const CASES = [Second.AFTER_READS, Second.WORKER].flatMap((kind) => THREADED.map((each) => ({ ...each, name: `${each.name}, ${kind}`, kind })))
/** The files that the programs use, and one that says whether the kernel still knows which path is which. */
const PREPARE = "mkdir -p /work/aaaa /work/bbbb; echo one >/work/aaaa/f; echo second >/work/bbbb/f; chmod 777 /work /work/aaaa /work/bbbb"
const LOOK = "echo $(cat /work/aaaa/f) $(cat /work/bbbb/f); wc -c </work/aaaa/f"

await apart(import.meta.path, CASES, async ({ program, kind }) => {
  const second = new SecondThread(kind, 1)
  const n = await Neighbourhood.open(second.options)
  await n.host.files.put("/work/h0", program, 0o755)
  const damage: string[] = []
  let status = "none"
  for (let round = 0; round < ROUNDS && damage.length === 0; round++) {
    await n.beside(PREPARE)
    await second.keepSecret(n)
    const { result, wrong } = await n.beside("/work/h0", RUN_MS)
    status = String(result?.status ?? "stopped")
    damage.push(...wrong, ...second.leaked(result?.out))
    const { result: looked } = await n.beside(LOOK)
    if (!looked || /[^a-z0-9\s]/.test(looked.out)) damage.push(`the files say ${JSON.stringify(looked?.out)}`)
  }
  second.end()
  console.error(`status ${status}, ${second.count} memories`)
  return { ...(second.count === 0 && { found: "it had no shared memory, so nothing was tried" }), damage }
}, LIMIT_MS)
