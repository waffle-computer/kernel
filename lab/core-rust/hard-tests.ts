/** Runs one of the tests of `hard.ts` in a process, see there. */
import { between } from "./between.ts"
import { coreFile } from "./files.ts"
import { stopClock } from "../combined/core/world.ts"
import { noted } from "./noted.ts"
import { stopped } from "./stopped.ts"
import { checkStores, saveReached, strayStores } from "./store-check.ts"
import { together } from "./together.ts"
import { chooseCore } from "./version.ts"
import { Core } from "../../packages/waffle/kernel/core/core.ts"

const [kind = "", ...rest] = process.argv.slice(2)
const [a, b, c] = rest.map(Number)
/** Between two loads, nothing in the usual build pauses. */
const file = kind === "between" ? (path: string) => coreFile(path.replace(/^checked/, "loads")) : coreFile
const choose = (): Promise<void> => chooseCore(process.env.LAB_CORE, file)
stopClock()
if (kind !== "together") await choose()
if (kind === "stopped" && process.env.LAB_CORE === Core.CHECKED) await checkStores()
const run = { between, noted, stopped: () => stopped(a ?? 0, b ?? 1, rest[2]), together: () => together(a ?? 1, b ?? 10, c ?? 3000, choose, true) }[kind]
if (!run) throw new Error("between, noted, stopped or together?")
const { text, bad: found } = await run()
await saveReached()
const bad = found.concat(Array.from(strayStores))
console.log(bad.length === 0 ? `ok: ${text}` : `WRONG\n${bad.slice(0, 60).join("\n")}\n${text}`)
process.exit(bad.length === 0 ? 0 : 1)
