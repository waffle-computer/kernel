/** Keep what the works print on this Linux machine, with only the programs of the release and the stand-ins. Usage: bun works-expected.ts */
import { mkdtemp, readdir, rm, symlink } from "node:fs/promises"
import { PROGRAMS, SCRATCH } from "../combined/places.ts"
import { onLinux } from "./linux.ts"
import { DATA_FROM } from "./site.ts"
import { PROBES, WORKS } from "./works.ts"

const STAND_INS = `${import.meta.dir}/stand-ins`
const { programs } = (await Bun.file(`${PROGRAMS}/manifest.json`).json()) as { programs: { id: string }[] }
const tools = await mkdtemp(`${SCRATCH}/redesign-programs-`)
const names = programs.map(({ id }) => id).filter((id) => Bun.which(id, { PATH: "/usr/bin" })).concat("python3")
for (const name of names) await symlink(`/usr/bin/${name}`, `${tools}/${name}`)
for (const name of ["sh", "dash"]) await symlink("/usr/bin/bash", `${tools}/${name}`)
for (const name of await readdir(STAND_INS)) await Bun.write(`${tools}/${name}`, Bun.file(`${STAND_INS}/${name}`))
await Bun.$`chmod 755 ${tools}`
await Bun.$`chmod -R u+x ${tools}`.quiet().nothrow()
const answers: Record<string, string> = {}
await Promise.all(WORKS.concat(PROBES).map(async ({ id, before, script }) => {
  const started = performance.now()
  const { out, err, status } = await onLinux(script, { seen: { [DATA_FROM]: "/data", [tools]: "/tools" }, path: "/tools", ...(before && { before }) })
  console.log(id, `${(performance.now() - started).toFixed(0)} ms`, status, JSON.stringify(out).slice(0, 200), err.slice(0, 300))
  answers[id] = out
}))
await rm(tools, { recursive: true })
const ids = WORKS.concat(PROBES).map(({ id }) => id)
await Bun.write(`${import.meta.dir}/works-expected.json`, `${JSON.stringify(Object.fromEntries(ids.map((id) => [id, answers[id]])), null, 1)}\n`)
