/**
 * What the core adds to a download, in each language, with the JavaScript on both sides of the boundary. Minified, every
 * file compressed alone. Usage: bun sizes.ts
 */
import { brotliCompressSync, gzipSync } from "node:zlib"

const HERE = import.meta.dir
const COMBINED = `${HERE}/../combined`
type Stand = Readonly<Record<string, string>>
const only = (names: string, imports: string): string => `${imports}
const versions = [${names}]
export const versionOf = (name) => versions.find((version) => version.name === name) ?? versions[0]`
const GENERAL = 'import { general } from "./five.ts"'
const VERSIONS = "combined/core/version.ts"
const NO_STEPS = { "combined/core/checked.ts": "export const arm = () => undefined\nexport const disarm = arm" }
const CHECKED = "core-rust/checked.ts"
const NO_RUST = "export const coreOf = () => undefined\nexport const checkedOf = coreOf\nexport const Mishap = {}"
/** Each entry replaces files of the lab by what a page would load instead. */
const KINDS: Readonly<Record<string, Stand>> = {
  "general code only": { ...NO_STEPS, [VERSIONS]: only("general", GENERAL), [CHECKED]: NO_RUST },
  "with the fast TypeScript": { ...NO_STEPS, [VERSIONS]: only("general, fast", `${GENERAL}\nimport { fast } from "./fast.ts"`), [CHECKED]: NO_RUST },
  "with Rust": {
    ...NO_STEPS,
    [VERSIONS]: only("general", GENERAL),
    [CHECKED]: 'import { RustCore } from "./core.ts"\nexport const coreOf = (modules, worker) => new RustCore(modules, worker)\nexport const checkedOf = () => undefined\nexport const Mishap = {}',
  },
}
async function build(entry: string, stand: Stand): Promise<Uint8Array> {
  const built = await Bun.build({
    entrypoints: [entry], target: "browser", format: "esm", minify: true, define: { "process.env.LAB_FIVE": '""' },
    plugins: [{
      name: "stand-ins",
      setup(builder) {
        builder.onLoad({ filter: /\.ts$/ }, async ({ path }) => {
          const name = Object.keys(stand).find((end) => path.endsWith(end))
          return { contents: name ? stand[name]! : await Bun.file(path).text(), loader: "ts" }
        })
      },
    }],
  })
  if (!built.success) throw new Error(built.logs.join("\n"))
  return new Uint8Array(await built.outputs[0]!.arrayBuffer())
}
type Sizes = readonly [raw: number, gzip: number, brotli: number]
const measured = (bytes: Uint8Array): Sizes => [bytes.length, gzipSync(bytes, { level: 9 }).length, brotliCompressSync(bytes).length]
const show = (name: string, sizes: Sizes): void => console.log(name.padEnd(44), sizes.map((n) => n.toLocaleString("en-US").padStart(9)).join(""))
const sum = (all: readonly Sizes[]): Sizes => [0, 1, 2].map((i) => all.reduce((total, sizes) => total + sizes[i]!, 0)) as unknown as Sizes
const less = (a: Sizes, b: Sizes): Sizes => a.map((n, i) => n - b[i]!) as unknown as Sizes

console.log("".padEnd(44), ["raw", "gzip -9", "brotli"].map((name) => name.padStart(9)).join(""))
const modules = await Promise.all(["kernel", "bridge"].map(async (name) => measured(await Bun.file(`${HERE}/out/plain/${name}.wasm`).bytes())))
show("kernel.wasm", modules[0]!)
show("bridge.wasm", modules[1]!)
const workers = new Map(await Promise.all(Object.entries(KINDS).map(async ([kind, stand]) => [kind, measured(await build(`${COMBINED}/worker.ts`, stand))] as const)))
const base = workers.get("general code only")!
for (const [kind, sizes] of workers) show(`worker.js ${kind}`, sizes)
show("the fast TypeScript adds", less(workers.get("with the fast TypeScript")!, base))
show("Rust adds, both modules and its JavaScript", sum([less(workers.get("with Rust")!, base), ...modules]))
/** The TypeScript that a whole port would replace, and what stays around it. */
const PARTS: Readonly<Record<string, string>> = {
  "tables, locks and undo (general)": 'export * from "../files/src/shared/shared-store.ts"; export * from "../files/src/shared/undo.ts"',
  "processes, signals, pipes (kernel.ts)": 'export * from "../combined/kernel/kernel.ts"',
  "both together": 'export * from "../files/src/shared/shared-store.ts"; export * from "../files/src/shared/undo.ts"; export * from "../combined/kernel/kernel.ts"',
  "both, and the calls on them": 'export * from "../files/src/shared/shared-store.ts"; export * from "../files/src/shared/undo.ts"; export * from "../combined/kernel/kernel.ts"; export * from "../combined/calls.ts"; export * from "../combined/files.ts"',
}
// This file stands in for the entry, because an entry has to exist.
for (const [name, source] of Object.entries(PARTS)) show(name, measured(await build(import.meta.path, { "core-rust/sizes.ts": source })))
