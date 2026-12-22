import { readFileSync } from "node:fs"
import selection from "../../../browser/gpu/stream.json"
import { compileSchema } from "../../../tooling/gpu-stream.ts"

// Historical ABI digests include C callback policy that the replay worker never loads.
const yaml = readFileSync(
  new URL("../../../browser/gpu/upstream/webgpu.yml", import.meta.url),
  "utf8",
)
export const gpuSchema = compileSchema(Bun.YAML.parse(yaml), selection)
