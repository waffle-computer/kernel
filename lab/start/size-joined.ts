/**
 * What several files of a lab weigh together: minified, with their common parts only once, each file compressed on its own.
 * An entry is `a.ts+b.ts`, which is one script that has both. With `~` before it, it is fetched only when it is needed, as
 * is all that an entry imports with `import()`. Everything whose path matches WITHOUT is left out.
 * Usage: bun size-joined.ts LAB [WITHOUT] -- ENTRY...
 */
import { brotliCompressSync, constants, gzipSync } from "node:zlib"

const [lab, ...rest] = process.argv.slice(2) as [string, ...string[]]
const at = rest.indexOf("--")
const without = at > 0 ? new RegExp(rest[0]!) : undefined
const files = rest.slice(at + 1)
const names = files.map((_, i) => `entry-${i}`)
const LATER = "~"
const built = await Bun.build({
  entrypoints: names, target: "browser", format: "esm", minify: true, splitting: true, metafile: true,
  define: { "process.env.LAB_FIVE": '""' },
  plugins: [{
    name: "entries",
    setup(build) {
      build.onResolve({ filter: /^entry-\d+$/ }, ({ path }) => ({ path, namespace: "entry" }))
      build.onLoad({ filter: /.*/, namespace: "entry" }, ({ path }) => {
        const parts = files[names.indexOf(path)]!.replace(LATER, "").split("+")
        // What an entry exports must stay, or the bundler drops it.
        const text = parts.map((part, i) => `import * as m${i} from "${lab}/${part}"`).concat(`globalThis.kept = [${parts.map((_, i) => `m${i}`)}]`)
        return { contents: text.join("\n"), loader: "ts" }
      })
      if (without) build.onResolve({ filter: /^\./ }, ({ path }) => (without.test(path) ? { path, external: true } : undefined))
    },
  }],
})
if (!built.success || !built.metafile) throw new AggregateError(built.logs)
const { outputs } = built.metafile
const baseOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1)
const known = new Map(Object.entries(outputs).map(([path, output]) => [baseOf(path), output]))

/** What is there before anybody asks for more: the first entries and all that they import at once. */
const first = new Set<string>()
const add = (path: string): void => {
  const name = baseOf(path)
  const output = known.get(name)
  if (!output || first.has(name)) return
  first.add(name)
  for (const { path: next, kind } of output.imports) if (kind === "import-statement") add(next)
}
for (const [path, { entryPoint }] of Object.entries(outputs)) {
  const index = names.findIndex((name) => entryPoint?.endsWith(name))
  if (index >= 0 && !files[index]!.startsWith(LATER)) add(path)
}
interface Size { readonly path: string; readonly isFirst: boolean; readonly min: number; readonly gzip: number; readonly brotli: number }
const sizes = await Promise.all(built.outputs.map(async (out): Promise<Size> => {
  const bytes = new Uint8Array(await out.arrayBuffer())
  return {
    path: baseOf(out.path), isFirst: first.has(baseOf(out.path)), min: bytes.length, gzip: gzipSync(bytes, { level: 9 }).length,
    brotli: brotliCompressSync(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).length,
  }
}))
const sum = (some: readonly Size[]): Record<string, number> => Object.fromEntries((["min", "gzip", "brotli"] as const).map((key) => [key, some.reduce((all, size) => all + size[key], 0)]))
console.log(JSON.stringify({ lab: lab.split("/").slice(-2).join("/"), files, all: sum(sizes), first: sum(sizes.filter(({ isFirst }) => isFirst)), later: sum(sizes.filter(({ isFirst }) => !isFirst)) }))
const isTold = Boolean(process.env.MODULES)
for (const { path, isFirst, min, gzip, brotli } of isTold ? sizes : []) {
  const inside = Object.entries(known.get(path)!.inputs).sort(([, a], [, b]) => b.bytesInOutput - a.bytesInOutput)
  console.log(isFirst ? "first" : "later", path, min, gzip, brotli)
  for (const [module, { bytesInOutput }] of inside) console.log(String(bytesInOutput).padStart(8), module.slice(module.lastIndexOf("/lab/") + 1).replace(/.*packages\/waffle/, "main"))
}
