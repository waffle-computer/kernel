// Writes the built lab into a directory that runs without the repository: bun freeze.ts OUT
import { mkdirSync, rmSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { buildPage, buildShared } from "./build.ts"

const PAGES = ["floor", "shell", "crash", "kernelbench", "memory", "soak", "pipes", "dead", "kill", "stall"]
const out = resolve(process.argv[2]!)
rmSync(out, { recursive: true, force: true })
const write = async (path: string, body: Uint8Array | string) => {
  mkdirSync(dirname(join(out, path)), { recursive: true })
  await Bun.write(join(out, path), body)
}
for (const [path, body] of await buildShared()) await write(path, body)
for (const page of PAGES) for (const [path, body] of await buildPage(join(import.meta.dir, "..", page))) await write(`pages/${page}${path}`, body)
const run = await Bun.build({ entrypoints: [join(import.meta.dir, "run.ts")], target: "bun", external: ["playwright", "./build.ts"] })
if (!run.success) throw new AggregateError(run.logs, "bundle run.ts")
await write("run.js", await run.outputs[0]!.text())
const git = Bun.spawnSync(["git", "-C", import.meta.dir, "describe", "--always", "--dirty", "--abbrev=12"]).stdout.toString()
await write("commit.txt", git)
