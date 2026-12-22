/** What each version of the five calls adds to a page's download, minified. Usage: bun sizes.ts */
import { brotliCompressSync, gzipSync } from "node:zlib"

const HERE = import.meta.dir
const show = (name: string, bytes: Uint8Array<ArrayBuffer>): void => console.log(name.padEnd(34), String(bytes.length).padStart(8), String(gzipSync(bytes, { level: 9 }).length).padStart(8), String(brotliCompressSync(bytes).length).padStart(8))
/** A Worker's script when only these versions exist. */
async function worker(imports: string, versions: string): Promise<Uint8Array<ArrayBuffer>> {
  const only = `${imports}
const versions = [${versions}]
export const versionOf = (name) => versions.find((version) => version.name === name) ?? versions[0]`
  const built = await Bun.build({
    entrypoints: [`${HERE}/../worker.ts`], target: "browser", format: "esm", minify: true, define: { "process.env.LAB_FIVE": '""' },
    plugins: [{ name: "versions", setup(build) { build.onLoad({ filter: /combined\/core\/version\.ts$/ }, () => ({ contents: only, loader: "ts" })) } }],
  })
  if (!built.success) throw new Error(built.logs.join("\n"))
  return new Uint8Array(await built.outputs[0]!.arrayBuffer())
}
console.log("".padEnd(34), "raw".padStart(8), "gzip -9".padStart(8), "brotli".padStart(8))
const general = 'import { general } from "./five.ts"'
show("worker.js with the general code", await worker(general, "general"))
show("worker.js with the fast version too", await worker(`${general}\nimport { fast } from "./fast.ts"`, "general, fast"))
for (const name of ["kernel", "bridge"]) show(`${name}.wasm`, await Bun.file(`${HERE}/../../core-rust/out/plain/${name}.wasm`).bytes())
