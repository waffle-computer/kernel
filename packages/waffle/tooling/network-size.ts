import { resolve } from "node:path"
import { splitGraph } from "./runtime-size.js"

const ACTIVATION = "browser/net/runtime.ts"

/**
 * The page network a runtime loads on first use. `activation` is what that first use fetches;
 * `totalEmitted` adds the parts loaded later, such as the DNS forwarder and name lookup.
 */
export async function networkSize(root = resolve(import.meta.dir, "..")) {
  const graph = await splitGraph([ACTIVATION], root)
  return { activation: graph.gzip(graph.flowChunks([])), totalEmitted: graph.totalGzip }
}

if (import.meta.main) console.log(JSON.stringify(await networkSize()))
