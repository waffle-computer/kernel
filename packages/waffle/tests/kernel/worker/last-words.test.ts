/** What a program died of is written for it. When that can't be done, it ends all the same, and so does who waits for it. */
import { expect } from "bun:test"
import { STDERR } from "../../../kernel/abi/last-words.ts"
import { DASH, ENV, run, sh } from "../../../kernel/worker/driver.ts"
import type { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { Op } from "../../../kernel/worker/wasm-code.ts"
import { bootReleased } from "../check.ts"
import { testReleased } from "../program-tests.ts"
import { catching, MAKES } from "./catching.ts"
import { build } from "./module.ts"

const breaks = build({ functions: [{ code: [Op.UNREACHABLE], export: "_start" }], pages: 1 })
const SCRIPT = "/work/breaks | cat; /work/breaks; echo $?"

testReleased("a program that breaks down says so once on its own stderr", async () => {
  const host = await bootReleased()
  host.files.makeDirs("/work")
  await host.files.put("/work/breaks", breaks, 0o755)
  const { out, err } = await sh(host, SCRIPT)
  const lines = err.trimEnd().split("\n")
  expect(out).toBe("1\n")
  expect(lines).toHaveLength(2)
  for (const line of lines) expect(line).toMatch(/unreachable/i)
  expect(host.kernel.audit()).toEqual([])
})

const PROGRAM = "/work/catching"
/** Runs a program whose call takes the lock and then throws `error`. */
async function broken(host: SuspendHost, error: Error) {
  const { calls, files } = host
  const { mkdir } = calls
  files.makeDirs("/work")
  await files.put(PROGRAM, catching(MAKES, false), 0o755)
  calls.mkdir = () => {
    calls.mkdir = mkdir
    files.begin()
    throw error
  }
  const said: Uint8Array[] = []
  const ended = await run(host, {
    argv: [DASH, "-c", `exec ${PROGRAM}`],
    env: ENV,
    cwd: "/work",
    stdout: () => {},
    stderr: (bytes) => void said.push(bytes.slice()),
  })
  expect(host.kernel.mutex.holder).toBe(0)
  expect((await sh(host, "echo went on")).out).toBe("went on\n")
  expect(host.kernel.audit()).toEqual([])
  return { ended, said: Buffer.concat(said).toString() }
}
testReleased(
  "when a call breaks down, the last words are why, and its lock is back by then",
  async () => {
    const host = await bootReleased()
    const { calls, kernel } = host
    const { write } = calls
    const holders: number[] = []
    calls.write = (p, fd, bytes) => {
      if (fd === STDERR) holders.push(kernel.mutex.holder)
      return write.call(calls, p, fd, bytes)
    }
    expect(await broken(host, new TypeError("a fault"))).toEqual({
      ended: { code: 1, signal: 0 },
      said: "TypeError: a fault\n",
    })
    expect(holders).toEqual([0])
  },
)
testReleased("a stack that runs out in a call is a signal, without a message", async () => {
  const host = await bootReleased()
  const { ended, said } = await broken(host, new RangeError("a full stack"))
  expect({ signal: ended.signal, said }).toEqual({ signal: 11, said: "" })
})
testReleased("a program ends also when writing its last words breaks down", async () => {
  const told: string[] = []
  const host = await bootReleased({ diagnostic: (text) => told.push(text) })
  const { calls, files } = host
  const { write } = calls
  calls.write = (p, fd, bytes) => {
    if (fd !== STDERR) return write.call(calls, p, fd, bytes)
    files.begin()
    throw new Error("says the test")
  }
  expect(await broken(host, new TypeError("a fault"))).toEqual({
    ended: { code: 1, signal: 0 },
    said: "",
  })
  expect(told.join("")).toMatch(/no last words of process \d+: Error: says the test/)
})
