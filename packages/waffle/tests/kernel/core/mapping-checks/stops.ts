/**
 * What a call on a mapped file leaves behind when its Worker ends or throws in the middle of it.
 * `LAB_CORE=rust-checked LAB_CORE_MODULES=... bun packages/waffle/tests/kernel/core/mapping-checks/stops.ts [CASE...]`.
 * The build for pages has no stops. It runs each case to its end.
 */
import { stopClock } from "../../world.ts"
import { Core, coreNamed } from "../builds.ts"
import { coreFile } from "../files.ts"
import { runCases } from "../findings.ts"
import { chooseCore } from "../version.ts"
import { buffers } from "./buffers.ts"
import { copies } from "./copies.ts"
import { stopped } from "./harness.ts"
import { transfers } from "./pages.ts"
import { reads } from "./reads.ts"
import { holders, turns } from "./turns.ts"

const core = coreNamed(process.env.LAB_CORE)
if (core === Core.TYPESCRIPT) throw new Error("mapped files need a Rust core")
const checks = Object.entries({
  ...turns,
  ...holders,
  ...buffers,
  ...transfers,
  ...copies,
  ...reads,
})

stopClock()
await chooseCore(core, coreFile)
await runCases(
  Object.fromEntries(checks.map(([name, check]) => [name, stopped(name, check)])),
  () => false,
)
