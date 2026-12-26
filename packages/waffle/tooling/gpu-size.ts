import { gzipSync } from "node:zlib"
import { resolve } from "node:path"
import { splitGraph } from "./runtime-size.js"

async function measure(entry: string): Promise<number> {
  const result = await Bun.build({
    entrypoints: [entry],
    target: "browser",
    format: "esm",
    minify: true,
  })
  const output = result.outputs[0]
  if (!result.success || !output)
    throw new AggregateError(result.logs, `GPU bundle failed: ${entry}`)
  return gzipSync(Buffer.from(await output.arrayBuffer()), { level: 9 }).byteLength
}

export async function gpuSize(root = resolve(import.meta.dir, "..")) {
  const [display, displayServiceGraph, guest, service] = await Promise.all([
    measure(resolve(root, "browser/display/owner.ts")),
    splitGraph(["browser/display/service-worker.ts"], root),
    measure(resolve(root, "kernel/graphics/calls.ts")),
    measure(resolve(root, "browser/display/service-worker.ts")),
  ])
  const displayService = displayServiceGraph.gzip(
    displayServiceGraph.flowChunks(["browser/display/service.ts"]),
  )
  return { display, displayService, guest, service }
}

if (import.meta.main) console.log(JSON.stringify(await gpuSize()))
