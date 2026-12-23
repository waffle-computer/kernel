/** How long a write from the page takes beside four programs that copy. Usage: writes.ts [ROUNDS] [ENGINE...] */
import { mkdtemp, rm } from "node:fs/promises"
import { loadavg } from "node:os"
import { buildInto, type Engine, openLab } from "../combined/browsers.ts"
import { SCRATCH } from "../combined/places.ts"

const [rounds = "3", ...asked] = process.argv.slice(2)
const engines = (asked.length > 0 ? asked : ["chromium", "firefox", "webkit"]) as Engine[]
const LIMIT_MS = 60_000
const dist = await mkdtemp(`${SCRATCH}/writes-`)
// As it ships: without the checks of the lock.
await buildInto(dist, undefined, import.meta.dir)
let bad = 0
try {
  for (let round = 0; round < Number(rounds); round++) for (const engine of engines) await tryEngine(engine)
} finally {
  await rm(dist, { recursive: true, force: true })
}
async function tryEngine(engine: Engine): Promise<void> {
  const lab = await openLab(engine, { dist })
  try {
    const got = await Promise.race([lab.call("writes"), Bun.sleep(LIMIT_MS).then(() => undefined)])
    if (!got) bad++
    console.log(engine, lab.version, "load", loadavg()[0]!.toFixed(1), JSON.stringify(got ?? (await lab.call("tables"))))
  } finally {
    await lab.close()
  }
}
process.exit(bad)
