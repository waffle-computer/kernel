/** Build a lab, and put its programs beside it, for `ab.ts` or a machine that has no packages. Usage: bun freeze.ts LAB_DIRECTORY OUT [ENTRIES], with the folder of a part whose page it is, such as `terminals`. */
import { cp, readdir } from "node:fs/promises"

const [directory, out, entries] = process.argv.slice(2) as [string, string, string?]
const { buildInto } = (await import(`${directory}/combined/browsers.ts`)) as typeof import("./browsers.ts")
const { PROGRAMS } = (await import(`${directory}/combined/places.ts`)) as typeof import("./places.ts")
await buildInto(`${out}/dist`, undefined, entries && `${directory}/${entries}`)
await cp(`${directory}/../commit.txt`, `${out}/commit.txt`)
for (const name of await readdir(PROGRAMS))
  if (name === "manifest.json" || name.endsWith(".wasm")) await cp(`${PROGRAMS}/${name}`, `${out}/programs/${name}`)
