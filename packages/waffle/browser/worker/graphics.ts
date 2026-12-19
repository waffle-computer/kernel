import { ExecutableFormatError } from "../../proc/start-failure.js"
import type { GraphicsGuest } from "../gpu/guest.js"
import { importsGpu } from "../display/gpu-imports.js"
import type { GraphicsConnection } from "../display/protocol.js"

/**
 * The graphics imports an image links. A program that links WebGPU starts without a graphics
 * session too, as a Linux program linked to GPU libraries starts on a machine without a GPU.
 */
export async function prepareGraphics(
  { graphics, module }: { graphics?: GraphicsConnection; module: WebAssembly.Module },
  memory: () => WebAssembly.Memory | undefined,
  live: () => void,
): Promise<GraphicsGuest | undefined> {
  if (!graphics && !importsGpu(module)) return undefined
  const { createAbsentGraphicsGuest, createGraphicsGuest } = await import("../gpu/guest.js")
  live()
  const bound = () => {
    const value = memory()
    if (!value) throw new ExecutableFormatError("Graphics memory is not bound")
    return value
  }
  if (!graphics) return createAbsentGraphicsGuest(bound, live)
  return createGraphicsGuest(graphics, bound, live)
}
