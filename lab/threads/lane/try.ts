/** Run commands in one engine with some programs behind lanes, and print what they answer. Usage: try.ts ENGINE LANE,... COMMAND... */
import { openLab } from "../../combined/browsers.ts"
import type { Engine } from "../../home/browsers.ts"

const [engine, lanes, ...commands] = process.argv.slice(2) as [Engine, string, ...string[]]
const HANG_MS = Number(process.env.HANG_MS ?? 20_000)
const guests = (process.env.GUESTS ?? "costs,costs-lane,jsguest").split(",")
const lab = await openLab(engine, { guests })
await lab.call("boot", { guests, workers: 3, warm: 2, runners: 2, host: { lanes: lanes.split(","), traceLanes: Boolean(process.env.TRACE) }, ...JSON.parse(process.env.BOOT ?? "{}") })
await lab.call("put", "/work/big", Array.from({ length: 1 << 20 }, () => 1))
for (const command of commands) {
  const hang = Bun.sleep(HANG_MS).then(async () => `HANG ${await Promise.race([lab.call("whereabouts"), Bun.sleep(1000)])}`)
  console.log(command.slice(0, 200), JSON.stringify(await Promise.race([lab.call("sh", command), hang])).slice(0, 3000))
}
console.log(JSON.stringify(await lab.call("pageAudit")))
await lab.close()
