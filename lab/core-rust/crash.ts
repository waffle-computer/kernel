/**
 * The module traps in the middle of a call, as with a bug of its own, or the stack of the engine runs out somewhere in a
 * call. Only the process that called may end. Usage: bun crash.ts ENGINE|bun [SECONDS] [PART]
 * PART: `traps` or `stacks` for one half only, with all of the time.
 */
import type { Result } from "../combined/driver.ts"
import { Mishap } from "./checked.ts"
import { openTarget } from "./target.ts"

const [engine = "bun", seconds = "15", part = ""] = process.argv.slice(2)
const HANG_MS = 30_000
const target = await openTarget(engine)
/** What the test does right now. */
let doing = ""
const lab = {
  ...target,
  async call<T>(op: string, ...args: unknown[]): Promise<T> {
    const hang = setTimeout(async () => {
      console.log(engine, "WRONG", "no answer to", op, ...args, doing, await Promise.race([target.call("describe"), Bun.sleep(1000)]))
      process.exit(1)
    }, HANG_MS)
    try {
      return await target.call<T>(op, ...args)
    } finally {
      clearTimeout(hang)
    }
  },
}
/** Every kind of call, with a file that is made and one that goes. */
const WORK = "echo a >f; cat f f >g; clear; cp g h; rm f g h; mkdir -p d/e; rmdir d/e d; echo done"
const AFTER = "echo a >f; cat f f | wc -c; rm -rf f g h d; clear | wc -c; echo fine"
const FINE = "4\n11\nfine\n"
/** Steps of the module that `WORK` takes, more or less. */
const STEPS = 1500
let bad = 0
function wrong(what: string, found: unknown): void {
  bad++
  if (bad < 10) console.log(engine, "WRONG", what, JSON.stringify(found))
}
async function afterwards(what: string): Promise<void> {
  const got = await lab.call<Result>("sh", AFTER)
  if (got.out !== FINE || got.status !== 0) wrong(`${what}: a command after it`, got)
  const audit = await lab.call<string[]>("audit")
  if (audit.length > 0) wrong(`${what}: the tables`, audit)
  const counts = await lab.call("counts")
  if (JSON.stringify(counts) !== JSON.stringify(before)) wrong(`${what}: left behind`, counts)
}
await lab.call("sh", AFTER)
const before = await lab.call("counts")
const seen = { traps: 0, survived: 0, overflows: 0, untouched: 0 }
/** Each half has half of the time, or all of it when it runs alone. */
function until(name: string): number {
  const all = Number(seconds) * 1000
  if (part === "") return performance.now() + all / 2
  return performance.now() + (part === name ? all : 0)
}
const end = until("traps")
while (performance.now() < end && bad === 0) {
  const step = Math.floor(Math.random() * STEPS)
  doing = `after a trap at step ${step}`
  await lab.call("arm", step, Mishap.TRAP)
  const { out, status } = await lab.call<Result>("sh", WORK)
  await lab.call("disarm")
  if (out.endsWith("done\n") && status === 0) seen.survived++
  seen.traps++
  await afterwards(`a trap at step ${step}`)
}
const over = until("stacks")
for (let skew = 0; performance.now() < over && bad === 0; skew++) {
  doing = `with a full stack, skewed by ${skew}`
  const { status } = await lab.call<Result>("sh", `core deep ${skew}`)
  // SIGSEGV, as for a full stack anywhere else.
  if (status !== 139) wrong(`a full stack, skewed by ${skew}`, status)
  seen.overflows++
  await afterwards(`a full stack, skewed by ${skew}`)
}
console.log(engine, lab.version, bad === 0 ? "right" : "WRONG", JSON.stringify(seen), JSON.stringify(before))
await lab.close()
process.exit(Math.min(bad, 1))
