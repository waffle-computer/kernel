/** What a page downloads for the prototype, without this folder's measuring code. Usage: bun size.ts LAB_DIRECTORY... */
import { gzipSync } from "node:zlib"

const PARTS = ["page", "worker", "disk-worker"]
/** Loaded only for the first program that is not from the system image. `main` has it already. */
const LAZY = /rewriter-internal\.ts$/
const MEASURING = /isolation\/(delay-ops|page-key)\.ts$/
const plugins: Bun.BunPlugin[] = [{
  name: "without",
  setup(build) {
    build.onResolve({ filter: LAZY }, ({ path }) => ({ path, external: true }))
    build.onLoad({ filter: MEASURING }, () => ({ contents: "export const delayOps = () => ({}), pageKey = () => {}", loader: "js" }))
  },
}]
const LEVEL = 9
/** Loaded for the first large program that is not from the system image. */
const LATER = ["admission-worker"]
async function sizeOf(lab: string, part: string): Promise<number> {
  const built = await Bun.build({ entrypoints: [`${lab}/combined/${part}.ts`], target: "browser", format: "esm", minify: true, plugins })
  if (!built.success) throw new AggregateError(built.logs)
  return gzipSync(await built.outputs[0]!.arrayBuffer(), { level: LEVEL }).length
}
for (const lab of process.argv.slice(2)) {
  const sizes = await Promise.all(PARTS.map((part) => sizeOf(lab, part)))
  console.log(`${lab}: ${PARTS.map((part, i) => `${part} ${sizes[i]}`).join(", ")}, together ${sizes.reduce((sum, size) => sum + size, 0)} bytes`)
  for (const part of LATER) if (await Bun.file(`${lab}/combined/${part}.ts`).exists()) console.log(`  later ${part} ${await sizeOf(lab, part)}`)
}
