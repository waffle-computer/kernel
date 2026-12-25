/** What a program died of is written for it. When that can't be done, it ends all the same, and so does who waits for it. */
import { expect } from "bun:test"
import { sh } from "../../../kernel/worker/driver.ts"
import { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { Op } from "../../../kernel/worker/wasm-code.ts"
import { bootReleased } from "../check.ts"
import { testReleased } from "../program-tests.ts"
import { build } from "./module.ts"

const breaks = build({ functions: [{ code: [Op.UNREACHABLE], export: "_start" }], pages: 1 })
const SCRIPT = "/work/breaks | cat; /work/breaks; echo $?"

async function run(Host?: typeof SuspendHost) {
  const told: string[] = []
  const host = await bootReleased({ diagnostic: (text) => told.push(text), ...(Host && { Host }) })
  host.files.makeDirs("/work")
  await host.files.put("/work/breaks", breaks, 0o755)
  const { out, err } = await sh(host, SCRIPT)
  expect(host.kernel.audit()).toEqual([])
  return { out, err: err.trimEnd().split("\n"), told: told.join("") }
}

testReleased("a program that breaks down says so once on its own stderr", async () => {
  const { out, err } = await run()
  expect(out).toBe("1\n")
  expect(err).toHaveLength(2)
  for (const line of err) expect(line).toMatch(/unreachable/i)
})
testReleased("a program ends also when writing its last words fails", async () => {
  class Mute extends SuspendHost {
    protected override writeLast(): Promise<void> {
      return Promise.reject(new Error("says the test"))
    }
  }
  const { out, err, told } = await run(Mute)
  expect({ out, err }).toEqual({ out: "1\n", err: [""] })
  expect(told.match(/no last words of process \d+: Error: says the test/g)).toHaveLength(2)
})
