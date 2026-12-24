/** Programs behind a lane start others that nobody has compiled. Their Worker does that, and must not sleep meanwhile. */
import { afterAll, beforeAll, expect, test } from "bun:test"
import { sourceOf } from "../../../kernel/late/source.ts"
import { exited } from "../core.ts"
import { type Lanes, openLanes } from "./lane-page.ts"
import { ending, execs, spawns } from "./lane-programs.ts"

const HANG_MS = 20_000
const [EXECS, SPAWNS] = ["/work/execs", "/work/spawns"]
/** Each program ends with a status of its own, so each is another one for the kernel. */
let next = 1
let lanes: Lanes
beforeAll(async () => {
  const workers: Worker[] = []
  // One for each way to start, because a program that is compiled already needs no wait.
  const system = { "by-exec": ending(next++), "by-spawn": ending(next++) }
  const starters = { execs: execs(EXECS), spawns: spawns(SPAWNS) }
  const wanted = (_: unknown, number: number, init: { readonly port: MessagePort }): void => {
    const runner = new Worker(new URL("./lane-runner.ts", import.meta.url))
    runner.postMessage(init, [init.port])
    workers[number] = runner
  }
  const compiled = ({ send }: { send(message: object): void }, compiled: object): void =>
    send({ compiled })
  lanes = await openLanes({ ...system, ...starters }, Object.keys(starters), { wanted, compiled })
  afterAll(() => {
    for (const runner of workers) runner.terminate()
    lanes.close()
  })
})

type Put = (at: string, status: number) => Promise<unknown> | void
const put = (path: string, bytes: Uint8Array): void => lanes.host.files.putNow(path, bytes, 0o755)
const fromFile: Put = (at, status) => put(at, ending(status))
const KINDS: Readonly<Record<string, Put>> = {
  "in a file": fromFile,
  "in a large file": (at, status) => put(at, ending(status, 300 * 1024)),
  "that the page vouches for": async (at, status) => {
    const bytes = ending(status)
    lanes.vouched.add(await sourceOf(bytes), bytes.length)
    put(at, bytes)
  },
  "that a script names": (at, status) => {
    fromFile(`${at}-runs`, status)
    put(at, new TextEncoder().encode(`#!${at}-runs\n`))
  },
}
const WAYS = { exec: ["/usr/bin/execs", EXECS], spawn: ["/usr/bin/spawns", SPAWNS] } as const
const started = async (way: keyof typeof WAYS): Promise<number> => {
  const pid = lanes.start(WAYS[way][0])
  const [who, status] = await lanes.ended()
  expect(who).toBe(pid)
  return status
}
for (const way of ["exec", "spawn"] as const) {
  for (const [kind, prepare] of Object.entries(KINDS))
    test(
      `${way} of a program ${kind}`,
      async () => {
        const status = next++
        await prepare(WAYS[way][1], status)
        expect(await started(way)).toBe(exited(status))
        expect(await started(way)).toBe(exited(status))
      },
      HANG_MS,
    )
  test(
    `${way} of a program of the system`,
    async () => {
      lanes.host.files.putNow(WAYS[way][1], new TextEncoder().encode(`#!/usr/bin/by-${way}\n`))
      expect(await started(way)).toBe(exited(way === "exec" ? 1 : 2))
    },
    HANG_MS,
  )
}
