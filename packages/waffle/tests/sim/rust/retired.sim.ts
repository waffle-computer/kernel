import { expect, test } from "bun:test"
import { answerOf } from "../../../kernel/core/reply.ts"
import { brokenRulesIn } from "../../kernel/audit/rules.ts"
import { Errno } from "../../../kernel/tables/layout.ts"
import { MaskChange } from "../../../kernel/tables/process.ts"
import { aloneOf } from "../engine.ts"
import { setWorkerOf } from "../parts/scene.ts"
import { AT, formatTables, PAGES_WORKER } from "../parts/tables.ts"
import { HANG_MS } from "../seed-tests.ts"
import { kernelInRust } from "./build.ts"
import { RUST_CHANGES } from "./planted.ts"
import { SceneInRust } from "./scene.ts"

const WORKER = 0
const MODULE = 0

class Retiring extends SceneInRust {
  afterExit(parent: number): readonly number[] {
    this.begin()
    const caller = this.core.caller(this.beginThread(parent, MODULE))
    const { retire, set_mask } = this.core.kernel
    if (typeof retire !== "function" || typeof set_mask !== "function")
      throw new Error("missing thread calls")
    this.works(retire(caller))
    const fast = answerOf(this.calls.mask(caller, MaskChange.Set, 0))
    const locked = set_mask(caller, MaskChange.Set, 0)
    return [fast, locked]
  }
}

test(
  "a retired thread still blocks every signal after either mask call",
  async () => {
    const alone = aloneOf(await kernelInRust(RUST_CHANGES))
    const memory = alone.memory.buffer as ArrayBufferLike as SharedArrayBuffer
    formatTables(memory)
    const page = new SceneInRust(PAGES_WORKER, alone)
    const parent = page.fork(page.host())
    setWorkerOf(memory, parent, PAGES_WORKER)
    const answers = new Retiring(WORKER, alone).afterExit(parent)
    expect(brokenRulesIn(memory, AT)).toEqual([])
    expect(answers).toEqual([-Errno.SRCH, -Errno.SRCH])
  },
  HANG_MS,
)
