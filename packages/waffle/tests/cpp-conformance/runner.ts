import { buildFixtures } from "./build.js"
import { matrix } from "./matrix.js"

const args = process.argv.slice(2)
const bunOnly = args.length === 1 && args[0] === "--bun"
if (args.length && !bunOnly) throw new Error("usage: bun runner.ts [--bun]")

await matrix(await buildFixtures(), bunOnly)
