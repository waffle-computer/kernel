/** Runs one of the tests of `hard.ts` in a process, see there. */
import { coreFile } from "./files.ts"
import { stopClock } from "../combined/core/world.ts"
import { noted } from "./noted.ts"
import { stopped } from "./stopped.ts"
import { together } from "./together.ts"
import { chooseCore } from "./version.ts"

const [kind = "", ...rest] = process.argv.slice(2)
const [a, b, c] = rest.map(Number)
const choose = (): Promise<void> => chooseCore(process.env.LAB_CORE, coreFile)
stopClock()
if (kind !== "together") await choose()
const run = { noted, stopped: () => stopped(a ?? 0, b ?? 1, rest[2]), together: () => together(a ?? 1, b ?? 10, c ?? 3000, choose, true) }[kind]
if (!run) throw new Error("noted, stopped or together?")
const { text, bad } = await run()
console.log(bad.length === 0 ? `ok: ${text}` : `WRONG\n${bad.slice(0, 60).join("\n")}\n${text}`)
process.exit(bad.length === 0 ? 0 : 1)
