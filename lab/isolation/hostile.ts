/** Hostile programs beside a neighbour. Usage: bun hostile.ts [CASE]. Exit status: how many cases did harm. */
import { apart } from "./apart.ts"
import { HOSTILE } from "./hostile-cases.ts"
import { Neighbourhood } from "./neighbour.ts"

const LIMIT_MS = 20_000
await apart(import.meta.path, HOSTILE, async ({ programs, script, prepare, look }) => {
  const n = await Neighbourhood.open()
  for (const [i, bytes] of programs.entries()) await n.host.files.put(`/work/h${i}`, bytes, 0o755)
  prepare?.(n)
  const { result, wrong } = await n.beside(script ?? programs.map((_, i) => `/work/h${i}`).join("; "))
  // Two runs that nobody disturbs: the instances that were kept must not break the next ones.
  const after = await n.beside("echo a | cat")
  const found = await look?.(n, result?.out ?? "")
  const said = result && `status ${result.status}, ${JSON.stringify(result.out + result.err).slice(0, 80)}`
  console.error(said ?? "it had to be killed")
  return { ...(found && { found }), damage: wrong.concat(after.wrong) }
}, LIMIT_MS)
