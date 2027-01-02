/** Where a Worker gets what the forked processes of a program go on in: copies of its functions, in modules of their own. */
import { companionOf } from "./compile.ts"
import { NoForkFile } from "./fork-errno.ts"
import { forkCopies, forkTool, programBytes } from "./fork-files.ts"
import { ENOMEM } from "../abi/wire.ts"
import type { Copies, Forking } from "./options.ts"
import { forkInside, isPackedModule, packedOf } from "./packed.ts"
import { undone } from "./undo.ts"

/** The build has made them for a packed program. When the page can't get its file, and for any other program, they are made here. */
export async function companion(
  program: Forking,
  file: number,
  signal: AbortSignal,
): Promise<Copies> {
  const inside = forkInside(program.module)
  const module = await (inside ? WebAssembly.compile(inside) : fromBuild(program, file, signal))
  return module ? { module, hasAll: false } : { module: await made(program, signal), hasAll: true }
}
async function fromBuild(
  { id, module }: Forking,
  file: number,
  signal: AbortSignal,
): Promise<WebAssembly.Module | undefined> {
  if (!isPackedModule(module)) return undefined
  const content = packedOf(module).fork!.copies[file]!
  try {
    return await forkCopies({ program: id, file, content }, signal)
  } catch (error) {
    // Without memory for them there is none to make them either.
    if (error instanceof NoForkFile && error.errno !== ENOMEM) return undefined
    throw error
  }
}
/** All of them, whatever files the build has. That takes a while, and happens once in a page. */
async function made(program: Forking, signal: AbortSignal): Promise<WebAssembly.Module> {
  const synthesize = await forkTool(signal)
  const source = program.bytes() ?? (program.brought ??= await programBytes(program.id, signal))
  return WebAssembly.compile(
    companionOf(isPackedModule(program.module) ? undone(source) : source, synthesize),
  )
}
