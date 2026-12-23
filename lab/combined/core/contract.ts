/**
 * Whether the calls in `core/` do what they must, and leave whole tables wherever their Worker ends. In a process:
 * `bun lab/combined/core/contract.ts [PART...]`, in an engine: `bun lab/combined/core/contract-browser.ts ENGINE`.
 */
import { coreFile } from "../../../packages/waffle/tests/kernel/built-core.ts"
import { chooseCore } from "../../core-rust/version.ts"
import { PARTS, runPart, show } from "./parts.ts"

const wanted = process.argv.slice(2)
if (wanted.length === 1) {
  await chooseCore(process.env.LAB_CORE, coreFile)
  const result = runPart(wanted[0]!)
  show("bun", wanted[0]!, result)
  process.exit(result.bad.length === 0 ? 0 : 1)
}
const codes = await Promise.all((wanted.length > 0 ? wanted : PARTS).map((part) => Bun.spawn([process.execPath, import.meta.path, part], { stdout: "inherit", stderr: "inherit" }).exited))
process.exit(codes.some((code) => code !== 0) ? 1 : 0)
