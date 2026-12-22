/** What a Worker's script costs a page's download, minified. Usage: bun sizes.ts [FILE...], by default `worker.ts` */
import { resolve } from "node:path"
import { brotliCompressSync, gzipSync } from "node:zlib"

const files = process.argv.slice(2)
const show = (name: string, bytes: Uint8Array<ArrayBuffer>): void => console.log(name.padEnd(60), String(bytes.length).padStart(8), String(gzipSync(bytes, { level: 9 }).length).padStart(8), String(brotliCompressSync(bytes).length).padStart(8))
console.log("".padEnd(60), "raw".padStart(8), "gzip -9".padStart(8), "brotli".padStart(8))
for (const file of files.length > 0 ? files : [`${import.meta.dir}/../worker.ts`]) {
  const built = await Bun.build({ entrypoints: [resolve(file)], target: "browser", format: "esm", minify: true })
  if (!built.success) throw new Error(built.logs.join("\n"))
  show(file.split("/").slice(-4).join("/"), new Uint8Array(await built.outputs[0]!.arrayBuffer()))
}
