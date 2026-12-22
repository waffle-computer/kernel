/** Build a lab for a machine that has no packages. Usage: bun freeze.ts LAB_DIRECTORY OUT */
import { cp, readdir } from "node:fs/promises"

const [directory, out] = process.argv.slice(2) as [string, string]
const { buildInto } = (await import(`${directory}/combined/browsers.ts`)) as typeof import("./browsers.ts")
const { PROGRAMS } = (await import(`${directory}/combined/places.ts`)) as typeof import("./places.ts")
await buildInto(`${out}/dist`)
await cp(directory, `${out}/lab`, { recursive: true })
await cp(`${directory}/../commit.txt`, `${out}/commit.txt`)
for (const name of await readdir(PROGRAMS))
  if (name === "manifest.json" || name.endsWith(".wasm")) await cp(`${PROGRAMS}/${name}`, `${out}/programs/${name}`)
