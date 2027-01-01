/** Run the full histories before writing either file. A change of an answer needs a reason, so nothing else runs this. */
import { writeFileSync } from "node:fs"
import type { OrderWriter } from "./order-answers.ts"
import { buildPackage, PackageScript } from "../runner/package-files.ts"

if (process.argv.length !== 2) throw new Error("recording requires all seeds")
// First, because everything else takes only the kernel of the build that it finds when it is imported.
await buildPackage(PackageScript.KERNEL)
const { Core } = await import("./builds.ts")
process.env.LAB_CORE = Core.RUST
const { clock } = await import("../world.ts")
const { runMaking } = await import("./making.ts")
const { runVolumes } = await import("./volumes.ts")
const writer: OrderWriter = new Map()
const beginning = clock.now
await runMaking(writer)
clock.now = beginning
await runVolumes(writer)
for (const [file, lines] of writer) {
  writeFileSync(file, lines.join("\n") + "\n")
  console.log(`${file.pathname}: ${lines.length} answers`)
}
