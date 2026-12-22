/** What each version of the five calls adds to a page's download, minified. Usage: bun sizes.ts */
import { brotliCompressSync, gzipSync } from "node:zlib"

const HERE = import.meta.dir
const show = (name: string, bytes: Uint8Array<ArrayBuffer>): void => console.log(name.padEnd(34), String(bytes.length).padStart(8), String(gzipSync(bytes, { level: 9 }).length).padStart(8), String(brotliCompressSync(bytes).length).padStart(8))
/** What tests need of the fast version, and what loads the Rust module, are in every Worker of the lab. Here they can be left out. */
const NO_ENDS = "export const arm = () => {}, disarm = () => {}"
const NO_RUST = "export class RustCore {}"
/** A Worker's script when only these versions exist. */
async function worker(versions: readonly string[], withRust = false): Promise<Uint8Array<ArrayBuffer>> {
  const imports = versions.map((name) => `import { ${name} } from "./${name === "general" ? "five" : name}.ts"`)
  const only = `${imports.join("\n")}
const versions = [${versions.join()}]
export const versionOf = (name) => versions.find((version) => version.name === name) ?? versions[0]`
  const built = await Bun.build({
    entrypoints: [`${HERE}/../worker.ts`], target: "browser", format: "esm", minify: true, define: { "process.env.LAB_FIVE": '""' },
    plugins: [{
      name: "versions",
      setup(build) {
        build.onLoad({ filter: /combined\/core\/version\.ts$/ }, () => ({ contents: only, loader: "ts" }))
        build.onLoad({ filter: /combined\/core\/checked\.ts$/ }, () => ({ contents: NO_ENDS, loader: "ts" }))
        if (!withRust) build.onLoad({ filter: /core-rust\/core\.ts$/ }, () => ({ contents: NO_RUST, loader: "ts" }))
      },
    }],
  })
  if (!built.success) throw new Error(built.logs.join("\n"))
  return new Uint8Array(await built.outputs[0]!.arrayBuffer())
}
console.log("".padEnd(34), "raw".padStart(8), "gzip -9".padStart(8), "brotli".padStart(8))
show("worker.js, general code", await worker(["general"]))
show("worker.js, with the fast version", await worker(["general", "fast"]))
show("worker.js, with what loads Rust", await worker(["general"], true))
for (const name of ["kernel", "bridge"]) show(`${name}.wasm`, await Bun.file(`${HERE}/../../core-rust/out/plain/${name}.wasm`).bytes())
