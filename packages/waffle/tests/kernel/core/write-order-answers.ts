/** Run the full histories with both implementations before writing either file. */
import { writeFileSync } from "node:fs"
import { installNow } from "../../../kernel/late/system-image.ts"
import { Volumes } from "../core.ts"
import { comparisonFiles } from "../in-typescript.ts"
import { answering, clock, newWorker, type World } from "../world.ts"
import { Core } from "./builds.ts"
import { coreFile } from "./files.ts"
import { chooseCore } from "./version.ts"
import { runMaking } from "./making.ts"
import type { OrderWriter } from "./order-answers.ts"
import { runVolumes } from "./volumes.ts"

if (process.argv.length !== 2) throw new Error("recording requires all seeds")
process.env.LAB_CORE = Core.RUST
await chooseCore(Core.TYPESCRIPT, coreFile)
const comparison = { ...answering }
const references = new WeakMap<World, World>()
/** Only the answer writer runs the comparison on a restored copy of the current rows. */
function reference(world: World): World {
  const known = references.get(world)
  if (known) return known
  const { kernel, at, tasks } = world
  const made = newWorker(
    kernel.memory,
    at,
    kernel.worker,
    tasks,
    undefined,
    undefined,
    undefined,
    comparison,
  )
  references.set(world, made)
  return made
}
const writer: OrderWriter = {
  files: new Map(),
  reference: {
    make(world, orders) {
      const other = reference(world)
      for (const [at, order] of orders.entries()) {
        const answer = other.tryMaking(order)
        if (answer !== 0) return { answer, at }
      }
      return { answer: 0, at: orders.length }
    },
    install(world, image) {
      installNow(comparisonFiles(reference(world).files), image)
    },
    mount(world, path, options) {
      const files = comparisonFiles(reference(world).files)
      files.actFor(0, 0)
      return new Volumes(files).mount(path, options)
    },
    unmount(world, path) {
      const files = comparisonFiles(reference(world).files)
      files.actFor(0, 0)
      return new Volumes(files).unmount(path)
    },
  },
}
const beginning = clock.now
await runMaking(writer)
clock.now = beginning
await runVolumes(writer)
for (const [file, lines] of writer.files) {
  writeFileSync(file, lines.join("\n") + "\n")
  console.log(`${file.pathname}: ${lines.length} answers`)
}
