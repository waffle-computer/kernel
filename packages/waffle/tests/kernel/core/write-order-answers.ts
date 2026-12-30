/** Run the full histories with both implementations before writing either file. */
import { writeFileSync } from "node:fs"
import { installNow } from "../../../kernel/late/system-image.ts"
import { Volumes } from "../core.ts"
import { makerInTypeScript } from "../in-typescript.ts"
import { clock } from "../world.ts"
import { Core } from "./builds.ts"
import { runMaking } from "./making.ts"
import type { OrderWriter } from "./order-answers.ts"
import { runVolumes } from "./volumes.ts"

if (process.argv.length !== 2) throw new Error("recording requires all seeds")
process.env.LAB_CORE = Core.RUST
const writer: OrderWriter = {
  files: new Map(),
  reference: {
    make(world, orders) {
      const make = makerInTypeScript(world)
      for (const [at, order] of orders.entries()) {
        const answer = make(order)
        if (answer !== 0) return { answer, at }
      }
      return { answer: 0, at: orders.length }
    },
    install({ files }, image) {
      installNow(files, image)
    },
    mount({ files }, path, options) {
      files.actFor(0, 0)
      return new Volumes(files).mount(path, options)
    },
    unmount({ files }, path) {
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
