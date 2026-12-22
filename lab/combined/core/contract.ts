/**
 * Whether a version of the five calls answers like the general code and leaves the same tables. In a process:
 * `bun lab/combined/core/contract.ts [VERSION] [PART...]`, in an engine: `bun lab/combined/core/contract-browser.ts ENGINE [VERSION]`.
 */
import { PARTS, runPart, show } from "./parts.ts"

const [name = "general", ...wanted] = process.argv.slice(2)
if (wanted.length === 1) {
  const result = await runPart(name, wanted[0]!)
  show(name, wanted[0]!, result)
  process.exit(result.bad.length === 0 ? 0 : 1)
}
const codes = await Promise.all((wanted.length > 0 ? wanted : PARTS).map((part) => Bun.spawn([process.execPath, import.meta.path, name, part], { stdout: "inherit", stderr: "inherit" }).exited))
process.exit(codes.some((code) => code !== 0) ? 1 : 0)
