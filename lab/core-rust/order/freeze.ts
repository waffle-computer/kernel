/** The whole test as files for a machine without packages. Usage: bun freeze.ts OUT, and there bun OUT/order.js with `ORDER_DIST=OUT` */
import { buildInto } from "./build.ts"

const out = process.argv[2]!
await buildInto(out)
await buildInto(out, "bun", ["order"])
