/** A signal ends a program while it asks for a child. It gets none, and as on Linux the call never comes back to it. */
import { expect } from "bun:test"
import { P } from "../../../kernel/tables/layout.ts"
import { auditKernel } from "../audit/kernel.ts"
import { bootReleased } from "../check.ts"
import { HostSignals } from "../host-signals.ts"
import { testReleased } from "../program-tests.ts"
import { besideHost, sceneOf } from "../scene.ts"
import { QUIET, quiet, startsForever } from "./catching.ts"
import { ENV, run } from "./driver.ts"

const PROGRAM = "/work/starts"
const KILL = 9
/** It starts so many children before. */
const BEFORE = 3

testReleased("a program that is killed while it starts another one never hears of it", async () => {
  const host = await bootReleased()
  const { calls, kernel } = host
  const { root } = await sceneOf(host)
  root.put(PROGRAM, startsForever(), 0o755)
  root.put(QUIET, quiet(), 0o755)
  const { kernel: other } = await besideHost(host, kernel.worker + 1)
  const { spawnChild } = calls
  const answers: number[] = []
  calls.spawnChild = (p, request) => {
    if (answers.length === BEFORE)
      new HostSignals(other).killGroup(kernel.proc(p.slot, P.Group), KILL)
    const answer = spawnChild.call(calls, p, request)
    answers.push(answer)
    return answer
  }
  const ended = await run(host, {
    argv: [PROGRAM],
    env: ENV,
    cwd: "/work",
    stdout: () => {},
    stderr: () => {},
  })
  expect(ended).toEqual({ code: 0, signal: KILL })
  expect(answers.map((answer) => answer < 0)).toEqual([false, false, false, true])
  expect(auditKernel(kernel)).toEqual([])
})
