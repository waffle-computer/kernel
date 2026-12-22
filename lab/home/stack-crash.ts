/** When does an out-of-bounds store take the page down. Usage: bun stack-crash.ts ENGINE */
import { type Engine, type LaunchOptions, OLDER_CHROMIUM, openLab } from "./browsers.ts"

const engine = (process.argv[2] ?? "chromium") as Engine
const LIMIT_MS = 10_000

async function attempt(name: string, options: LaunchOptions, boot: Record<string, unknown> | undefined, op: string, ...args: unknown[]): Promise<void> {
  const lab = await openLab(engine, options)
  try {
    if (boot) await lab.call("boot", { pooled: true, ...boot })
    const result = await Promise.race([lab.call(op, ...args), Bun.sleep(LIMIT_MS).then(() => "HANG")])
    console.log(engine, lab.version, name, "|", JSON.stringify(result))
  } catch (error) {
    console.log(engine, lab.version, name, "| PAGE GONE", String(error).split("\n")[0]!.slice(0, 120))
  } finally {
    await lab.close()
  }
}
const FRAMED = ["/usr/bin/guest", "framed", "100000"]
const flags = (text: string): LaunchOptions => ({ args: [`--js-flags=${text}`] })

for (const ownStack of [false, true]) {
  const stack = ownStack ? "own stack" : "JSPI stack"
  await attempt(`framed, ${stack}`, {}, { ownStack }, "direct", FRAMED)
  await attempt(`framed, ${stack}, small depth`, {}, { ownStack }, "direct", ["/usr/bin/guest", "framed", "500"])
  await attempt(`wild, ${stack}`, {}, { ownStack }, "direct", ["/usr/bin/guest", "wild"])
  for (const depth of [10, 1000, 8000]) await attempt(`tiny module, ${stack}, depth ${depth}`, {}, undefined, "stackFault", depth, !ownStack)
  if (engine !== "chromium") continue
  await attempt(`framed, ${stack}, fast compiler only`, flags("--liftoff-only"), { ownStack }, "direct", FRAMED)
  await attempt(`framed, ${stack}, optimising compiler only`, flags("--no-liftoff"), { ownStack }, "direct", FRAMED)
  await attempt(`framed, ${stack}, bounds checks in code`, flags("--no-wasm-trap-handler"), { ownStack }, "direct", FRAMED)
  await attempt(`framed, ${stack}, older build`, { executablePath: OLDER_CHROMIUM }, { ownStack }, "direct", FRAMED)
}
process.exit(0)
