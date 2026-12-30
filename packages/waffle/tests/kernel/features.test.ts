import { afterAll, expect, test } from "bun:test"
import type { Placement } from "../../kernel/abi/placement.ts"
import { makeGuestImports } from "../../kernel/calls/imports.ts"
import type { Feature } from "../../kernel/feature.ts"
import { addFeatures } from "../../kernel/features.ts"
import type { Task } from "../../kernel/worker/task/task.ts"
import { makeWorld } from "./world.ts"
import { Core } from "./core/builds.ts"
import { chooseForFile } from "./scene.ts"

// This tries objects and calls that only the core in TypeScript has. The file goes with that one.
await chooseForFile(afterAll, Core.TYPESCRIPT)

const ANSWER = 42
/** Nothing here waits. */
const direct: Placement<Task> = {
  plain: (_seat, call) => call,
  blocking: (_seat, { call }) => call as unknown as WebAssembly.ImportValue,
  charge() {},
  renew: () => 0,
  budget: new WebAssembly.Global({ value: "i32", mutable: true }, 0),
  pause: () => {
    throw new Error("nothing here is long")
  },
}

test("a feature adds its tables, calls and imports to each kernel once, however often it is added", () => {
  const seen: string[] = []
  const feature: Feature = {
    tables: () => void seen.push("tables"),
    calls: () => void seen.push("calls"),
    imports: () => ({ "sample.answer": () => ANSWER }),
  }
  makeWorld()
  expect(seen).toEqual([])
  addFeatures([feature])
  addFeatures([feature])
  const { seat, guest, calls } = makeWorld()
  expect(seen).toEqual(["tables", "calls"])
  const wanted = [{ module: "sample", name: "answer" }]
  const { sample } = makeGuestImports(wanted, seat, guest, calls, direct)
  expect((sample!.answer as () => number)()).toBe(ANSWER)
})
