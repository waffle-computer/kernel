/** Build everything a queued job needs into one directory. Usage: bun freeze.ts DIR SCRIPT... */
import { buildInto } from "./browsers.ts"

const [out, ...scripts] = process.argv.slice(2)
await buildInto(out!)
const built = await Bun.build({ entrypoints: scripts.map((name) => `${import.meta.dir}/${name}.ts`), outdir: out, target: "bun", format: "esm", naming: "run-[name].js", external: ["/work/*"] })
if (!built.success) throw new Error(built.logs.join("\n"))
