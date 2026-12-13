import { gzipSync } from "node:zlib"
import { resolve } from "node:path"

async function measure(entry: string, splitting = false): Promise<number> {
  const result = await Bun.build({
    entrypoints: [entry],
    target: "browser",
    format: "esm",
    minify: true,
    splitting,
  })
  const output = splitting
    ? result.outputs.find((item) => item.kind === "entry-point")
    : result.outputs[0]
  if (!result.success || !output)
    throw new AggregateError(result.logs, `GPU bundle failed: ${entry}`)
  return gzipSync(Buffer.from(await output.arrayBuffer()), { level: 9 }).byteLength
}

export async function gpuSize(root = resolve(import.meta.dir, "..")) {
  const [display, displayService, guest, service] = await Promise.all([
    measure(resolve(root, "browser/display/owner.ts")),
    measure(resolve(root, "browser/display/service-worker.ts"), true),
    measure(resolve(root, "browser/gpu/guest.ts")),
    measure(resolve(root, "browser/display/service-worker.ts")),
  ])
  return { display, displayService, guest, service }
}

if (import.meta.main) console.log(JSON.stringify(await gpuSize()))
