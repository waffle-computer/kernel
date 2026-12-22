/** Everything that the page and its server need, in one folder for the Mac. Usage: build.ts OUT */
import { buildInto } from "../../combined/browsers.ts"
import { PROGRAMS } from "../../combined/places.ts"
import type { ProgramRow } from "../../combined/system-image.ts"

const [out] = process.argv.slice(2) as [string]
const NEEDED = ["dash", "cat", "clear"]
await buildInto(out, undefined, `${import.meta.dir}/..`)
for (const [name, target] of [["app", "browser"], ["serve", "bun"]] as const) {
  const built = await Bun.build({ entrypoints: [`${import.meta.dir}/${name}.ts`], outdir: out, naming: "[name].js", target, format: "esm", define: { "process.env.LAB_FIVE": '""' } })
  if (!built.success) throw new Error(built.logs.join("\n"))
}
const { programs } = (await Bun.file(`${PROGRAMS}/manifest.json`).json()) as { programs: ProgramRow[] }
const mine = programs.filter(({ id }) => NEEDED.includes(id))
await Bun.write(`${out}/programs/manifest.json`, JSON.stringify({ programs: mine }))
for (const { id } of mine) await Bun.write(`${out}/programs/${id}.wasm`, Bun.file(`${PROGRAMS}/${id}.wasm`))
