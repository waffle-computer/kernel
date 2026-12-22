/**
 * How much code several tabs need, here and on main. Every file is minified and compressed by itself, with nothing it imports.
 * So both sides are counted in the same way. Usage: bun size.ts [CHECKOUT_OF_MAIN]
 */
import { readdir } from "node:fs/promises"
import { gzipSync } from "node:zlib"

const HERE = import.meta.dir
const main = process.argv[2] ?? `${HERE}/../..`
const kernel = `${main}/packages/waffle`

async function minified(path: string): Promise<string> {
  const built = await Bun.build({
    entrypoints: [path], target: "browser", format: "esm", minify: true,
    plugins: [{ name: "alone", setup(build) { build.onResolve({ filter: /.*/ }, ({ path: wanted, importer }) => (importer ? { path: wanted, external: true } : undefined)) } }],
  })
  if (!built.success) throw new AggregateError(built.logs, path)
  return built.outputs[0]!.text()
}
async function count(name: string, paths: readonly string[]): Promise<void> {
  const [sources, texts] = await Promise.all([Promise.all(paths.map((path) => Bun.file(path).text())), Promise.all(paths.map(minified))])
  const lines = sources.reduce((sum, text) => sum + text.split("\n").length - 1, 0)
  const sum = (of: (text: string) => number): number => texts.reduce((all, text) => all + of(text), 0)
  console.log(JSON.stringify({ name, files: paths.length, lines, minified: sum((text) => text.length), gzip: sum((text) => gzipSync(text, { level: 9 }).length) }))
}
const own = (names: readonly string[]): string[] => names.map((name) => `${HERE}/${name}.ts`)
const inKernel = (names: readonly string[]): string[] => names.map((name) => `${kernel}/${name}`)
const ownership = (await readdir(`${kernel}/vfs/ownership`)).filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts")).map((name) => `vfs/ownership/${name}`)
const isView = (name: string): boolean => /view|terminal/.test(name)

await count("lab: who leads, and giving the file up", own(["tab", "news", "record", "disk-worker"]))
/** The store's part of it. A single tab needs most of this as well: opening the file, its end, and a clear. */
await count("lab: the volume's file, giving it up, and what the browser says of it", ["disk-file", "disk-hold", "disk-watch"].map((name) => `${HERE}/../files/src/shared/${name}.ts`))
await count("lab: the view, commands only", own(["view"]))
await count("main: who leads, and giving the files up", inKernel(ownership.filter((name) => !isView(name))))
await count("main: views and shared terminals", inKernel(ownership.filter(isView)))
/** What main needs beside that folder for the same promises, as far as I could tell by reading. */
const MORE = ["diskfs/opfs-layout", "diskfs/storage-availability", "diskfs/workspace-lock", "diskfs/workspace-catalog", "worker/exit-lock", "worker/disk-open"].map((name) => `vfs/${name}.ts`)
await count("main: the storage root's layout, the lock and what is left of a cleared site", inKernel(MORE.concat("core/worker-exit-lock.ts")))
