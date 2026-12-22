// Everything a lab page loads, by the path it is served at.
import { readdirSync } from "node:fs"
import { join } from "node:path"
import { buildCompanion, programBytes } from "./companions.ts"
import { FORKING, NAMES } from "./names.ts"

type Files = Map<string, Uint8Array | string>
const WAT = join(import.meta.dir, "../wat")

export async function buildPage(dir: string): Promise<Files> {
  const files: Files = new Map()
  for (const name of ["page", "worker"]) {
    const built = await Bun.build({ entrypoints: [join(dir, `${name}.ts`)], target: "browser", format: "esm" })
    if (!built.success) throw new AggregateError(built.logs, `bundle ${name}`)
    files.set(`/${name}.js`, await built.outputs[0]!.text())
  }
  return files
}

export async function buildShared(): Promise<Files> {
  const files: Files = new Map()
  for (const file of readdirSync(WAT)) {
    const built = Bun.spawnSync(["mise", "x", "wasm-tools@1.264.0", "--", "wasm-tools", "parse", join(WAT, file)])
    if (built.exitCode) throw new Error(built.stderr.toString())
    files.set(`/wat/${file.replace(".wat", ".wasm")}`, built.stdout)
  }
  for (const name of FORKING) files.set(`/companions/${name}.wasm`, await buildCompanion(name))
  for (const name of new Set<string>([...NAMES, "find", "git"])) files.set(`/programs/${name}.wasm`, await programBytes(name))
  return files
}
