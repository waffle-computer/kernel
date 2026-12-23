/** Runs one of the tests of `hard.ts` in a process, see there. */
import { between } from "./between.ts"
import { coreFile } from "../../packages/waffle/tests/kernel/built-core.ts"
import { stopClock } from "../combined/core/world.ts"
import { noted } from "./noted.ts"
import { stopped } from "./stopped.ts"
import { together } from "./together.ts"
import { chooseCore } from "./version.ts"

const [kind = "", ...rest] = process.argv.slice(2)
const [a, b, c] = rest.map(Number)
/** Between two loads, nothing in the usual build pauses. */
const file = kind === "between" ? (path: string) => coreFile(path.replace(/^checked/, "loads")) : coreFile
const choose = (): Promise<void> => chooseCore(process.env.LAB_CORE, file)
stopClock()
if (kind !== "together") await choose()
const run = { between, noted, stopped: () => stopped(a ?? 0, b ?? 1, rest[2]), together: () => together(a ?? 1, b ?? 10, c ?? 3000, choose, true) }[kind]
if (!run) throw new Error("between, noted, stopped or together?")
const { text, bad } = await run()
console.log(bad.length === 0 ? `ok: ${text}` : `WRONG\n${bad.slice(0, 60).join("\n")}\n${text}`)
process.exit(bad.length === 0 ? 0 : 1)
