import { ExecutableFormatError } from "../../proc/start-failure.js"
import { importsGpu } from "./gpu-imports.js"
import type { GraphicsGuest } from "../gpu/guest.js"
import type { GraphicsConnection } from "./protocol.js"

interface PreparedImage {
  readonly module: WebAssembly.Module
  readonly graphics?: GraphicsConnection
}

/**
 * The graphics imports an image links. A program that links WebGPU starts without a graphics
 * session too, as a Linux program linked to GPU libraries starts on a machine without a GPU.
 */
export async function prepareGraphics(
  { graphics: connection, module }: PreparedImage,
  memory: () => WebAssembly.Memory | undefined,
  live: () => void,
): Promise<GraphicsGuest | undefined> {
  if (!connection && !importsGpu(module)) return undefined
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
