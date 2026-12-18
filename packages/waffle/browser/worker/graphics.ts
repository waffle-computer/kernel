import { ExecutableFormatError } from "../../proc/start-failure.js"
import { importsGpu } from "../display/gpu-imports.js"
import type { GraphicsGuest } from "../gpu/guest.js"
import type { RuntimeWorkerRequest } from "./contracts.js"

/**
 * The graphics imports an image links. A program that links WebGPU starts without a graphics
 * session too, as a Linux program linked to GPU libraries starts on a machine without a GPU.
 */
export async function prepareGraphics(
  req: Pick<RuntimeWorkerRequest, "graphics" | "module">,
  memory: () => WebAssembly.Memory | undefined,
  live: () => void,
): Promise<GraphicsGuest | undefined> {
  const connection = req.graphics
  if (!connection && !importsGpu(req.module)) return undefined
  const { createAbsentGraphicsGuest, createGraphicsGuest } = await import("../gpu/guest.js")
  live()
  const bound = () => {
    const value = memory()
    if (!value) throw new ExecutableFormatError("Graphics memory is not bound")
    return value
  }
  if (!connection) return createAbsentGraphicsGuest(bound, live)
  return createGraphicsGuest(connection, bound, live)
}
