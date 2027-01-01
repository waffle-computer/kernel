/** The module that a forked process goes on in comes later than its program. Here the browser refuses it. */
import { expect } from "bun:test"
import { bootWith } from "../check.ts"
import { RELEASE } from "../places.ts"
import { testReleased } from "../program-tests.ts"
import { forkInside } from "../../../kernel/worker/packed.ts"
import { sh } from "./driver.ts"
import type { Copies, Forking, HostOptions } from "../../../kernel/worker/options.ts"
import type { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { auditKernel } from "../audit/kernel.ts"

type MakeCompanion = HostOptions["companion"]

const KILLED = 128 + 9
/** A whole module whose only function leaves a number that its type doesn't return. */
const REFUSED = new Uint8Array([
  0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 0x60, 0, 0, 3, 2, 1, 0, 10, 6, 1, 4, 0, 0x41, 0, 0x0b,
])
const refuses: MakeCompanion = async () => ({
  module: await WebAssembly.compile(REFUSED),
  hasAll: true,
})
/** The one that the build has put into the program. */
const isInside = async ({ module }: Forking): Promise<Copies> => ({
  module: await WebAssembly.compile(forkInside(module)!),
  hasAll: false,
})

/**
 * A machine with `dash`, and all that it says about programs that can't fork. A module inside a program is compiled as soon
 * as that starts. It is refused here before anything forks, so that each fork asks `companion` for it.
 */
async function start(companion: MakeCompanion): Promise<{ host: SuspendHost; said: string[] }> {
  const said: string[] = []
  const early = Promise.withResolvers<void>()
  let isEarly = true
  const host = await bootWith(
    [{ id: "dash", path: "/usr/bin/dash", aliases: [] }],
    () => `${RELEASE}/dash.wasm`,
    undefined,
    {
      companion: (...given) => (isEarly ? refuses : companion)(...given),
      diagnostic: (text) => {
        said.push(text)
        early.resolve()
      },
    },
  )
  await sh(host, ":")
  await early.promise
  isEarly = false
  said.length = 0
  return { host, said }
}

testReleased(
  "a fork fails when the module for its child is refused, and so does the next",
  async () => {
    let asked = 0
    const { host, said } = await start((...given) => {
      asked++
      return refuses(...given)
    })
    for (const time of [1, 2]) {
      const { out, err, status } = await sh(host, "trap 'echo ends' EXIT; (echo child); echo after")
      expect({ out, status }).toEqual({ out: "ends\n", status: 2 })
      expect(err).toContain("Cannot fork")
      expect(asked).toBe(time)
      expect(said).toHaveLength(time)
    }
    expect(said[0]).toStartWith("dash cannot fork: CompileError")
    expect(auditKernel(host.kernel)).toEqual([])
  },
)
testReleased("a program can fork as soon as the module for its child is right", async () => {
  let asked = 0
  const { host, said } = await start((...given) =>
    asked++ === 0 ? refuses(...given) : isInside(given[0]),
  )
  expect((await sh(host, "(echo child); echo after")).err).toContain("Cannot fork")
  expect(await sh(host, "(echo child); echo after")).toMatchObject({
    out: "child\nafter\n",
    err: "",
    status: 0,
  })
  expect({ asked, said: said.length }).toEqual({ asked: 2, said: 1 })
  expect(auditKernel(host.kernel)).toEqual([])
})
testReleased("nobody hears of a refusal once the program that forked is killed", async () => {
  const begun = Promise.withResolvers<void>()
  const refused = Promise.withResolvers<Copies>()
  const { host, said } = await start(() => {
    begun.resolve()
    return refused.promise
  })
  const number = Promise.withResolvers<string>()
  const ended = sh(host, "echo $$; (echo child); echo after", {
    atOnce: true,
    stdout: (bytes) => number.resolve(new TextDecoder().decode(bytes)),
  })
  const pid = (await number.promise).trim()
  await begun.promise
  await sh(host, `kill -9 ${pid}`)
  expect((await ended).status).toBe(KILLED)
  refused.reject(new WebAssembly.CompileError("too late"))
  await Bun.sleep(0)
  expect(said).toEqual([])
  expect(auditKernel(host.kernel)).toEqual([])
})
