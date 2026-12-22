/** One script on one kernel, to look at. Usage: bun try.ts ENGINE new|main memory|opfs SCRIPT [SHELL] */
import type { Engine } from "../home/browsers.ts"
import type { Ran, Storage } from "./machine.ts"
import { openSite, type System } from "./site.ts"

const [engine, system, storage, script, shell = "dash"] = process.argv.slice(2) as [Engine, System, Storage, string, string?]
const site = await openSite(engine, system)
await site.call("boot", { storage })
await site.call("works")
for (const { out, err, status, ms } of await site.call<Ran[]>("times", script, shell, 1)) console.log(out, err, status, `${ms.toFixed(0)} ms`)
await site.close()
process.exit(0)
