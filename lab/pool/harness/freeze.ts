// Writes the built lab into a directory that runs without the repository: bun freeze.ts OUT
import { mkdirSync, readdirSync, rmSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { buildPage, buildShared } from "./build.ts"

const PAGES = ["floor", "shell", "crash", "kernelbench", "memory", "soak", "pipes", "dead", "kill", "stall", "wake"]
const out = resolve(process.argv[2]!)
rmSync(out, { recursive: true, force: true })
const write = async (path: string, body: Uint8Array | string) => {
  mkdirSync(dirname(join(out, path)), { recursive: true })
  await Bun.write(join(out, path), body)
}
for (const [path, body] of await buildShared()) await write(path, body)
for (const page of PAGES) for (const [path, body] of await buildPage(join(import.meta.dir, "..", page))) await write(`pages/${page}${path}`, body)
for (const name of ["run", "batch"]) {
  const built = await Bun.build({ entrypoints: [join(import.meta.dir, `${name}.ts`)], target: "bun", external: ["playwright", "./build.ts"] })
  if (!built.success) throw new AggregateError(built.logs, `bundle ${name}.ts`)
  await write(`${name}.js`, await built.outputs[0]!.text())
}
for (const name of readdirSync(join(import.meta.dir, "batches"))) await write(`batches/${name}`, await Bun.file(join(import.meta.dir, "batches", name)).text())
const git = Bun.spawnSync(["git", "-C", import.meta.dir, "describe", "--always", "--dirty", "--abbrev=12"]).stdout.toString()
await write("commit.txt", git)
