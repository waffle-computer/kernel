/** The first FIFO and its replacements use the same calls. Only a replacement can wait for the lock. */
import type { HostCalls } from "../../../../kernel/core/host-calls.ts"
import { Files } from "../../../kernel/core.ts"
import { FileType, ROOT_INO } from "../../../../kernel/tables/files.ts"
import { offeredBy } from "../../rust/core.ts"
import { stagePath } from "../../rust/program.ts"
import { makesOf } from "../../rust/removes.ts"
import { SceneInRust } from "../../rust/scene.ts"
import type { WasmAlone } from "../../threads.ts"
import { type Scene, SceneInTypeScript } from "../scene.ts"
import { AT, PAGES_WORKER } from "../tables.ts"
import { MODE, PATH } from "./plan.ts"

/** abi::MAKE_FIFO in the mode of mknod. */
const MAKE_FIFO = 1 << 16

export const makeFifo = (files: Files): number =>
  files.node(ROOT_INO, PATH, FileType.FIFO, MODE, () => 0)

export function makerInRust(
  core: HostCalls,
  slot: number,
  memory: WebAssembly.Memory,
): () => number {
  const make = makesOf(offeredBy(core), memory)
  const caller = core.caller(slot)
  return () => make(caller, stagePath(core, PATH), core.stage.byteOffset, MODE | MAKE_FIFO)
}

interface FifoScene extends Scene {
  make(slot: number): number
}
class InTypeScript extends SceneInTypeScript implements FifoScene {
  make(): number {
    return makeFifo(new Files(this.memory, AT, this.worker + 1))
  }
}
class InRust extends SceneInRust implements FifoScene {
  constructor(private readonly alone: WasmAlone) {
    super(PAGES_WORKER, alone)
  }
  make(slot: number): number {
    return makerInRust(this.core, slot, this.alone.memory)()
  }
}

export const fifoSceneOf = (memory: SharedArrayBuffer, alone?: WasmAlone): FifoScene =>
  alone ? new InRust(alone) : new InTypeScript(memory, PAGES_WORKER)
