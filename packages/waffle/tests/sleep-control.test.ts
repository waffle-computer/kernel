import { expect, test } from "bun:test"
import { inspectDefaultLauncherAbi } from "../core/preview1-abi.js"
import { compileWat } from "./fixtures/preview1-runtime.js"

test("the launcher checks the four opt-in sleep import signatures", async () => {
  const imports = [
    ["sleep_read", 4],
    ["sleep_ppoll", 5],
    ["sleep_reserve", 2],
    ["sleep_resume", 0],
  ] as const
  for (const [name, arity] of imports) {
    for (const count of [arity, arity + 1]) {
      const source = await compileWat(
        name,
        `(module
        (import "runtime_proc" "${name}" (func (param ${"i32 ".repeat(count)}) (result i32)))
        (memory (export "memory") 1 1)
        (func (export "_start")))`,
      )
      expect(inspectDefaultLauncherAbi(source, { rewritten: false }).valid).toBe(count === arity)
    }
  }
})
