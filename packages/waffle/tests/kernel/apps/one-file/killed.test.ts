/** A program that is killed in the middle of a start. */
import { endApp } from "../trees.ts"
import { expect, test } from "bun:test"
import { Errno, exited, NONE, Signal, signaled } from "../../../../kernel/tables/layout.ts"
import { startErrnoOf } from "../../../../kernel/abi/child-status.ts"
import { clear, put } from "./changes.ts"
import { LOOKED_AT } from "./programs.ts"
import { COMMAND, EXECS, HANG_MS, NOTHING, type Options, SPAWNS_SCRIPT, world } from "./world.ts"

const PLACES: readonly (readonly [where: string, options: Options])[] = [
  ["here", {}],
  ["from a disk that forgets", { disk: true }],
  ["in another Worker", { isApart: true }],
  ["in another Worker, from a disk that forgets", { isApart: true, disk: true }],
]
const KILLED = [COMMAND, EXECS, SPAWNS_SCRIPT].flatMap(([start, path]) =>
  PLACES.map(([where, options]) => [start, where, path, options] as const),
)
test.each(KILLED)(
  "%s that starts %s is killed at any step, and leaves nothing open or counted",
  async (...[, , path, options]) => {
    const { other, kernel, run, runStatus, isClean } = await world(options)
    let killed = 0
    for (let step = 0, end = 0; end !== NONE; step++) {
      const dir = `/work/${step}`
      await put(other, dir)
      end = await runStatus(dir, path, (pid) => endApp(kernel, pid, Signal.KILL), step)
      if (end === signaled(Signal.KILL)) killed++
      // At its last steps it can still end by itself first, or hear that it gets no child.
      if (startErrnoOf(end) !== Errno.AGAIN)
        expect([signaled(Signal.KILL), exited(LOOKED_AT), exited(Errno.AGAIN), NONE]).toContain(end)
      expect(await run(dir, `${dir}/one`, NOTHING, 0)).toBe(LOOKED_AT)
      await clear(other, dir)
      await isClean()
    }
    expect(killed).toBeGreaterThan(0)
  },
  HANG_MS,
)
