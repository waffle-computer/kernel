/** A thread asks for another program by a relative path, and the file of that program is one that a user made. */
import { expect, test } from "bun:test"
import { BLOCK, GONE } from "../../../kernel/abi/calls.ts"
import { NO_STRINGS } from "../../../kernel/abi/exec-request.ts"
import { SystemImage } from "../../../kernel/late/system-image.ts"
import { compile } from "../../../kernel/worker/compile.ts"
import { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { rewriteInterruptsOwned } from "../../../interrupt/rewriter-internal.ts"
import { ending } from "../apps/one-file/programs.ts"
import { thread } from "../compare/case.ts"
import { F, newStat, NONE, P, ROOT_INO } from "../core.ts"
import { makeWorld } from "../world.ts"

const NAME = "next"
const ADMISSION = { admitter: async () => rewriteInterruptsOwned }
const HANG_MS = 20_000

test(
  "the next program is the file at the path, and the directory where the path began is let go of",
  async () => {
    const { files, kernel, seat } = makeWorld()
    const task = seat.proc
    files.putNow(`/open/${NAME}`, ending(7), 0o755)
    const program = newStat()
    expect(files.stat(ROOT_INO, `/open/${NAME}`, true, program)).toBe(0)
    const nothing = { entries: [], bytes: new SharedArrayBuffer(0) }
    const host = new SuspendHost(kernel, files, new SystemImage(nothing), {
      compile: (id, source, checked, signal) => compile(id, source, ADMISSION, checked, signal),
      companion: () => Promise.reject(new Error("nobody forks")),
    })
    thread({ kernel, task } as Parameters<typeof thread>[0])
    const request = { executable: NAME, argv: NO_STRINGS, environ: NO_STRINGS }
    const ask = (): number => host.calls.letGo(task, host.exec(task, request))
    let answer = ask()
    while (answer === BLOCK) {
      await Bun.sleep(1)
      answer = ask()
    }
    expect(answer).toBe(GONE)
    const file = kernel.proc(task.slot, P.Program) - 1
    expect(file).not.toBe(NONE)
    const opened = newStat()
    expect(files.fstat(kernel.fileWord(file, F.Target), opened)).toBe(0)
    expect(opened.ino).toBe(program.ino)
    expect([P.Uses, P.UsesToo].map((use) => kernel.proc(task.slot, use))).toEqual([0, 0])
    expect(kernel.audit()).toEqual([])
  },
  HANG_MS,
)
