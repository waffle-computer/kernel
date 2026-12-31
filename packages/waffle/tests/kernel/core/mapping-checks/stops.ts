/**
 * What a call on a mapped file leaves behind when its Worker ends or throws in the middle of it.
 * `LAB_CORE=rust-checked LAB_CORE_MODULES=... bun packages/waffle/tests/kernel/core/mapping-checks/stops.ts [CASE...]`.
 * The build for pages has no stops. It runs each case to its end.
 */
import { stopClock } from "../../world.ts"
import { Core, coreNamed } from "../builds.ts"
import { coreFile } from "../files.ts"
import { type Case, runCases } from "../findings.ts"
import { chooseCore } from "../version.ts"
import { buffers } from "./buffers.ts"
import { copies } from "./copies.ts"
import { type Check, stopped } from "./harness.ts"
import { transfers } from "./pages.ts"
import { caseStart, type StopPart, stopParts } from "./parts.ts"
import { reads } from "./reads.ts"
import { holders, turns } from "./turns.ts"

const core = coreNamed(process.env.LAB_CORE)
if (core === Core.TYPESCRIPT) throw new Error("mapped files need a Rust core")
const checks: Readonly<Record<StopPart, Readonly<Record<string, Check>>>> = {
  turns: { ...turns, ...holders },
  buffers,
  transfers,
  copies,
  reads,
}
const casesOf = (part: StopPart): [name: string, run: Case][] =>
  Object.entries(checks[part]).map(([name, check]) => [
    `${caseStart(part)} ${name}`,
    stopped(name, check),
  ])

stopClock()
await chooseCore(core, coreFile)
await runCases(Object.fromEntries(stopParts.flatMap(casesOf)), () => false)
