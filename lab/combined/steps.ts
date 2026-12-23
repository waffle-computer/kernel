/** The steps of `costs.ts` and the prompt test under Bun, each with a time limit. For finding a step that hangs. */
import { boot } from "./check.ts"
import { BUILD } from "./costs-script.ts"
import { sh } from "./driver.ts"
import { idleShells, prompts } from "./prompt.ts"

const LIMIT_MS = 15_000
const host = await boot()
const steps: Record<string, () => Promise<unknown>> = {
  hi: () => sh(host, "echo hi"),
  prompts: () => prompts(host, "clear", 3, 20),
  "one idle shell": () => idleShells(host, 1),
  "build script": () => sh(host, BUILD),
}
for (const [name, step] of Object.entries(steps)) {
  const started = performance.now()
  const got = await Promise.race([step().then((value) => JSON.stringify(value) ?? "done", String), Bun.sleep(LIMIT_MS)])
  console.log(name, got ?? `HANG\n${host.describe()}`, `${(performance.now() - started).toFixed(0)} ms`)
}
process.exit(0)
