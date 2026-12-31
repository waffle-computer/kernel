/** The first FIFO and its replacements use the same calls. Only a replacement can wait for the lock. */
import type { HostCalls } from "../../../../kernel/core/host-calls.ts"
import { offeredBy } from "../../rust/core.ts"
import { stagePath } from "../../rust/program.ts"
import { makesOf } from "../../rust/removes.ts"
import { SceneInRust } from "../../rust/scene.ts"
import { needed, type WasmAlone } from "../../threads.ts"
import { PAGES_WORKER } from "../tables.ts"
import { MODE, PATH } from "./plan.ts"

/** abi::MAKE_FIFO in the mode of mknod. */
const MAKE_FIFO = 1 << 16

export function makerInRust(
  core: HostCalls,
  slot: number,
  memory: WebAssembly.Memory,
): () => number {
  const make = makesOf(offeredBy(core), memory)
  const caller = core.caller(slot)
  return () => make(caller, stagePath(core, PATH), core.stage.byteOffset, MODE | MAKE_FIFO)
}

class FifoScene extends SceneInRust {
  constructor(private readonly alone: WasmAlone) {
    super(PAGES_WORKER, alone)
  }
  make(slot: number): number {
    return makerInRust(this.core, slot, this.alone.memory)()
  }
}

export const fifoSceneOf = (alone: WasmAlone | undefined): FifoScene => new FifoScene(needed(alone))
