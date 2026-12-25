/** The kernel itself fails while a program starts. */
import { expect, test } from "bun:test"
import { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { I32 } from "../../../kernel/worker/wasm-code.ts"
import { pageOn } from "../apps/page.ts"
import { bootWith } from "../check.ts"
import { appCount, Errno, exited, startErrnoOf } from "../core.ts"
import { build, call, constant } from "./module.ts"

const HANG_MS = 20_000
const PATH = "/usr/bin/seven"
const EXIT = { module: "wasi_snapshot_preview1", name: "proc_exit", params: [I32], results: [] }
const SEVEN = build({
  imports: [EXIT],
  functions: [{ code: constant(7).concat(call(0)), export: "_start" }],
})

/** Its first start breaks off in the middle. */
class BreaksOnce extends SuspendHost {
  private isBroken = false
  override exec(...given: Parameters<SuspendHost["exec"]>): number {
    if (this.isBroken) return super.exec(...given)
    this.isBroken = true
    throw new TypeError("no network")
  }
}
test(
  "a start that breaks off says why, and the Worker goes on",
  async () => {
    const host = await bootWith(
      [{ id: "seven", path: PATH, aliases: [] }],
      () => SEVEN,
      undefined,
      {
        Host: BreaksOnce,
        diagnostic: () => {},
      },
    )
    const { start, ended, kernel } = pageOn(host)
    const pid = start(PATH)
    const [over, status] = await ended()
    expect([over, startErrnoOf(status)]).toEqual([pid, Errno.IO])
    expect(appCount(kernel, pid)).toBe(0)
    expect(kernel.audit()).toEqual([])
    const next = start(PATH)
    expect(await ended()).toEqual([next, exited(7)])
  },
  HANG_MS,
)
