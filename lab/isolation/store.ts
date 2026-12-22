/** Hostile calls to the file store alone. Usage: bun store.ts [CASE]. Exit status: how many cases did harm. */
import { apart } from "./apart.ts"
import { bench, damage, STORE_CASES } from "./store-cases.ts"

const LIMIT_MS = 6000
await apart(import.meta.path, STORE_CASES, async ({ run }) => {
  const at = bench()
  const found = run(at)
  return { ...(found && { found }), damage: damage(at) }
}, LIMIT_MS)
