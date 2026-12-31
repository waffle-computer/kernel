/** Run the full histories before writing either file. A change of an answer needs a reason, so nothing else runs this. */
import { writeFileSync } from "node:fs"
import { clock } from "../world.ts"
import { Core } from "./builds.ts"
import { runMaking } from "./making.ts"
import type { OrderWriter } from "./order-answers.ts"
import { buildPackage, PackageScript } from "../runner/package-files.ts"
import { runVolumes } from "./volumes.ts"

if (process.argv.length !== 2) throw new Error("recording requires all seeds")
process.env.LAB_CORE = Core.RUST
await buildPackage(PackageScript.KERNEL)
const writer: OrderWriter = new Map()
const beginning = clock.now
await runMaking(writer)
clock.now = beginning
await runVolumes(writer)
for (const [file, lines] of writer) {
  writeFileSync(file, lines.join("\n") + "\n")
  console.log(`${file.pathname}: ${lines.length} answers`)
}
