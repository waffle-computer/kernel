/**
 * A program that grows its memory while idle shells live beside it, with JSPI and the placement rule.
 * Usage: bun growth.ts ENGINE [SHELLS,...] [MIB,...]. Every number of shells gets a browser of its own.
 */
import { type Engine, openLab } from "./browsers.ts"

const [engine = "webkit", shells = "0,3,8,12", sizes = "64,1024"] = process.argv.slice(2) as [Engine, string?, string?]
const LIMIT_MS = 30_000
const BOOT = { workers: 5, wait: "suspend", host: { spread: "busy" } }
interface Grown { readonly out: string; readonly status: number; readonly ms: number }

for (const count of shells.split(",").map(Number)) {
  const lab = await openLab(engine)
  try {
    await lab.call("boot", BOOT)
    await lab.call("idleShells", count)
    for (const mib of sizes.split(",").map(Number)) {
      const { made } = await lab.call<{ made: number }>("memories")
      const work = lab.call<Grown>("grow", mib)
      work.catch(() => {})
      const got = await Promise.race([work, Bun.sleep(LIMIT_MS)])
      const said = got ? `${got.ms.toFixed(0)} ms, status ${got.status}, ${got.out.trim()}` : `not finished after ${LIMIT_MS / 1000} s`
      console.log(`${engine} ${lab.version} ${count} idle shells, ${made} memories made before, ${await lab.call("workers")} Workers, grow to ${mib} MiB: ${said}`)
      if (!got) break
    }
  } catch (error) {
    console.log(`${engine} ${count} idle shells FAILED ${String(error).slice(0, 600)}`)
  }
  await Promise.race([lab.close(), Bun.sleep(5000)])
}
process.exit(0)
