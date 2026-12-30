/** A thread asks for another program by a relative path, and the file of that program is one that a user made. */
import { afterAll, expect, test } from "bun:test"
import { BLOCK, GONE } from "../../../kernel/abi/calls.ts"
import { NO_STRINGS } from "../../../kernel/abi/exec-request.ts"
import { SystemImage } from "../../../kernel/late/system-image.ts"
import { compile } from "../../../kernel/worker/compile.ts"
import { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { rewriteInterruptsOwned } from "../../../interrupt/rewriter-internal.ts"
import { ending } from "../apps/one-file/programs.ts"
import { AT_CWD } from "../callers.ts"
import { Program } from "../compare/program.ts"
import { thread } from "../compare/case.ts"
import { F, P } from "../../../kernel/tables/layout.ts"
import { HandleField, RustCore } from "../core.ts"
import { chooseForFile } from "../scene.ts"
import { makeWorld } from "../world.ts"
import { auditKernel } from "../audit/kernel.ts"

await chooseForFile(afterAll)

const NAME = "next"
const ADMISSION = { admitter: async () => rewriteInterruptsOwned }
const HANG_MS = 20_000

test(
  "the next program is the file at the path, and the directory where the path began is let go of",
  async () => {
    const world = makeWorld()
    const { files, kernel, seat, root, store, at } = world
    const task = seat.proc
    const path = `/open/${NAME}`
    root.put(path, ending(7), 0o755)
    const row = world.rowOf(path)
    const nothing = { entries: [], bytes: new SharedArrayBuffer(0) }
    // A host that isn't given one takes it away from its kernel.
    const { core } = kernel
    if (core && !(core instanceof RustCore)) throw new Error("expected the program Worker core")
    const host = new SuspendHost(kernel, files, new SystemImage(nothing), {
      core: core && (() => core),
      compile: (id, source, checked, signal) => compile(id, source, ADMISSION, checked, signal),
      companion: () => Promise.reject(new Error("nobody forks")),
    })
    thread(new Program(world, false, world.guest.memory))
    const request = { executable: NAME, argv: NO_STRINGS, environ: NO_STRINGS }
    let answer = host.exec(task, request)
    while (answer === BLOCK) {
      await Bun.sleep(1)
      answer = host.exec(task, request)
    }
    expect(answer).toBe(GONE)
    const file = kernel.proc(task.slot, P.Program) - 1
    expect(file).toBeGreaterThanOrEqual(0)
    const handle = at.handle + kernel.fileWord(file, F.Target) * HandleField.WORDS
    expect(store[handle + HandleField.INODE]).toBe(row)
    // Whoever called has left its program, so somebody else looks at the path.
    const seen = world.by.stat(world.tasks[1]!, AT_CWD, path, true)
    if (typeof seen === "number") throw new Error(`nobody finds the file any more: ${seen}`)
    expect(world.rowOf(seen)).toBe(row)
    expect([P.Uses, P.UsesToo].map((use) => kernel.proc(task.slot, use))).toEqual([0, 0])
    expect(auditKernel(kernel)).toEqual([])
  },
  HANG_MS,
)
