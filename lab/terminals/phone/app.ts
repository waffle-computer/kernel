/** What open connections take on a phone. It runs by itself: every count gets a page process of its own, and the server measures that process. */
import "../page.ts"
import { ops } from "../../combined/page.ts"
import { GUEST_NAMES } from "../../combined/guest-names.ts"

/** Connections, and bytes that wait on each in both directions. */
const PLANS = [[0, 0], [200, 100], [200, 4096], [200, 40_000], [0, 0]] as const
const ROUNDS = 3
const SETTLE_MS = 2500
const KEY = "waffle-connections"
const call = (name: string, ...args: unknown[]): Promise<unknown> => (ops as Record<string, (...args: unknown[]) => Promise<unknown>>)[name]!(...args)
const log = document.body.appendChild(document.createElement("pre"))

async function tell(plan: string, what: string, more: object = {}): Promise<void> {
  log.textContent += `${plan} ${what} ${JSON.stringify(more)}\n`
  await fetch("post", { method: "POST", body: JSON.stringify({ plan, what, agent: navigator.userAgent, ...more }) })
}
const settled = (): Promise<unknown> => new Promise((resolve) => setTimeout(resolve, SETTLE_MS))
async function run(count: number, bytes: number, plan: string): Promise<void> {
  await call("boot", { workers: 2, warm: 2, guests: GUEST_NAMES.concat("many") })
  await call("hold", 1, 100)
  await settled()
  await tell(plan, "before")
  const from = performance.now()
  const said = count === 0 ? "nothing" : await call("hold", count, bytes)
  const ms = Math.round(performance.now() - from)
  await settled()
  await tell(plan, "after", { said, ms })
}
const at = Number(localStorage.getItem(KEY) ?? 0)
if (at >= PLANS.length * ROUNDS) {
  await tell("all", "done")
} else {
  // A page that dies here goes on with the next one.
  localStorage.setItem(KEY, String(at + 1))
  const [count, bytes] = PLANS[at % PLANS.length]!
  const plan = `${count}x${bytes}`
  await run(count, bytes, plan).catch((error: unknown) => tell(plan, "failed", { error: String(error) }))
  location.replace("rest")
}
