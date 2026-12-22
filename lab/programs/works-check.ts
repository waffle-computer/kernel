/** The works on the joined kernel under Bun, in one Worker without a disk, for a quick look. Usage: bun works-check.ts [ID,...] */
import { readdir } from "node:fs/promises"
import { boot } from "../combined/check.ts"
import { ENV, sh } from "../combined/driver.ts"
import { PYTHON_MODULES } from "../combined/places.ts"
import { PYTHON_PATH, pythonModules } from "./python.ts"
import { DATA_FROM } from "./site.ts"
import { PROBES, type Work, WORKS } from "./works.ts"

const LIMIT_MS = 60_000
const STAND_INS = `${import.meta.dir}/stand-ins`
const answers = (await Bun.file(`${import.meta.dir}/works-expected.json`).json()) as Record<string, string>
const wanted = process.argv[2]?.split(",")
const env = { ...ENV, PYTHONPATH: PYTHON_PATH }

async function attempt({ id, before, script, shell, python }: Work): Promise<string> {
  const host = await boot()
  for (const name of await readdir(STAND_INS)) host.files.put(`/usr/bin/${name}`, await Bun.file(`${STAND_INS}/${name}`).bytes(), 0o755)
  for (const name of await readdir(DATA_FROM)) host.files.put(`/data/${name}`, await Bun.file(`${DATA_FROM}/${name}`).bytes())
  if (python) for (const [path, bytes] of await pythonModules(await Bun.file(PYTHON_MODULES).bytes())) host.files.put(path, bytes)
  if (before) await sh(host, before, { env })
  const got = await Promise.race([sh(host, script, { env, argv: [`/usr/bin/${shell}`, "-c", script] }), Bun.sleep(LIMIT_MS)])
  if (!got) return `HANG ${host.describe()}`
  return `${got.ms.toFixed(0)} ms ${got.out === answers[id] ? "right" : `WRONG ${JSON.stringify(got.out).slice(0, 300)} ${got.status} ${got.err.slice(-500)}`} ${JSON.stringify(host.counters)}`
}
for (const work of WORKS.concat(PROBES)) {
  if (wanted && !wanted.includes(work.id)) continue
  console.log(work.id, await attempt(work).catch((error: Error) => `FAILED ${String(error.stack).slice(0, 600)}`))
}
process.exit(0)
