/**
 * What this prototype weighs as it would ship: every file minified and compressed on its own, which is how the size work
 * measured main. Usage: bun size.ts [OUT.json]
 */
import { relative, resolve } from "node:path"
import { brotliCompressSync, constants, gzipSync } from "node:zlib"

const ROOT = resolve(import.meta.dir, "../..")
const ENTRIES = ["runtime.ts", "worker.ts", "disk.ts"].map((name) => `${import.meta.dir}/${name}`)
const built = await Bun.build({
  entrypoints: ENTRIES,
  target: "browser", format: "esm", minify: true, splitting: true, metafile: true, naming: { entry: "[name].[ext]", chunk: "[name]-[hash].[ext]" },
})
if (!built.success || !built.metafile) throw new AggregateError(built.logs)
const { outputs } = built.metafile
const files = await Promise.all(built.outputs.map(async (out) => {
  const bytes = new Uint8Array(await out.arrayBuffer())
  const { inputs, imports, entryPoint } = outputs[out.path]!
  return {
    path: out.path, entry: entryPoint, min: bytes.length, gzip: gzipSync(bytes, { level: 9 }).length,
    brotli: brotliCompressSync(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).length,
    imports: imports.map(({ kind, path }) => `${kind} ${path}`),
    modules: Object.fromEntries(Object.entries(inputs).map(([path, { bytesInOutput }]) => [relative(ROOT, resolve(path)), bytesInOutput])),
  }
}))
const total = (key: "min" | "gzip" | "brotli"): number => files.reduce((sum, file) => sum + file[key], 0)
for (const { path, min, gzip, brotli, imports } of files) console.log(path, min, gzip, brotli, imports.join(", "))
console.log("total", total("min"), total("gzip"), total("brotli"))
// One file for each Worker needs fewer round trips, and has what both use twice.
for (const entry of ENTRIES) {
  const alone = await Bun.build({ entrypoints: [entry], target: "browser", format: "esm", minify: true, splitting: true })
  const sizes = await Promise.all(alone.outputs.map(async (file) => `${file.path} ${gzipSync(new Uint8Array(await file.arrayBuffer()), { level: 9 }).length}`))
  console.log("alone", relative(import.meta.dir, entry), sizes.join(", "))
}
const modules = new Map<string, number>()
for (const { modules: inside } of files) for (const [path, bytes] of Object.entries(inside)) modules.set(path, (modules.get(path) ?? 0) + bytes)
for (const [path, bytes] of Array.from(modules).sort((a, b) => b[1] - a[1]).slice(0, 60)) console.log(String(bytes).padStart(8), path)
const [out] = process.argv.slice(2)
if (out) await Bun.write(out, JSON.stringify({ bun: Bun.version, files }, null, 1))
