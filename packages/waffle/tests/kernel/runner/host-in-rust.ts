/**
 * The runtime of Node and Bun with the core in Rust, for the scripts of `host-calls`. What ships there has no JavaScript for that core
 * yet, so all of it is bundled from the sources, with the threads' modules beside the scripts.
 */
import { cp } from "node:fs/promises"
import { join } from "node:path"
import type { BunPlugin } from "bun"
import { copyCore } from "../core/files.ts"
import { PACKAGE } from "./places.ts"
import { coreInRust, MODULES, mustAskForRust, WITH_RUST } from "./sites.ts"

const kernel = (path: string): string => join(PACKAGE, "kernel", path)
/** A runtime starts these by their addresses. No two have the same name. */
const THREADS: readonly string[] = [
  "node/entry.ts",
  "node/program.ts",
  "page/disk-worker.ts",
  "worker/admission/worker.ts",
].map(kernel)
/** Cases with threads of their own import these beside `program.ts`. */
const IN_FOLDER: readonly string[] = ["open-files", "for-threads"]
const ADDRESS = /new URL\("[^"]*\/([\w-]+)\.(ts|wasm)"/g

const besideEachOther: BunPlugin = {
  name: "the threads' modules beside the scripts",
  setup(build) {
    build.onLoad({ filter: /\/kernel\/node\/(places|thread)\.ts$/ }, async ({ path }) => {
      const source = await Bun.file(path).text()
      const contents = source.replace(
        ADDRESS,
        (_, name, ending) => `new URL("./${name}.${ending === "ts" ? "js" : ending}"`,
      )
      return { contents, loader: "ts" }
    })
  },
}
/** Bundles these too. `modules` is a folder that `scripts/build-kernel.ts` has made. */
export async function buildHost(
  scripts: readonly string[],
  out: string,
  modules: string,
): Promise<void> {
  const built = await Bun.build({
    entrypoints: scripts.concat(
      THREADS,
      IN_FOLDER.map((name) => kernel(`node/folder/${name}.ts`)),
    ),
    target: "node",
    format: "esm",
    // The sources, also for Node.
    conditions: ["bun"],
    splitting: true,
    outdir: out,
    naming: { entry: "[name].js", chunk: "[name]-[hash].js" },
    plugins: [besideEachOther, coreInRust("system-in-host.ts")],
    define: WITH_RUST,
  })
  if (!built.success) throw new AggregateError(built.logs, "cannot bundle the host's runtime")
  for (const name of IN_FOLDER)
    await Bun.write(join(out, `folder/${name}.js`), `export * from "../${name}.js"\n`)
  await cp(join(PACKAGE, "interrupt/wafflify.wasm"), join(out, "wafflify.wasm"))
  await copyCore(join(out, MODULES), modules)
  await mustAskForRust(out)
}
