/** The limit for a page's shared memory is one that `declareSharedMemoryPlatform` has made, and nothing that only looks like it. */
import { expect, test } from "bun:test"
import { createRuntime, runtimeAvailability } from "../../../../../kernel/page/api/start.ts"
import {
  declareSharedMemoryPlatform,
  defaultSharedMemoryPlatform,
} from "../../../../../memory/platform.ts"
import type { RuntimeOptions } from "../../../../../runtime.ts"

const made = declareSharedMemoryPlatform({ kind: "unbounded" })
const WRONG: readonly (readonly [string, unknown])[] = [
  ["one that an app has written itself", { kind: "unbounded", source: "application" }],
  ["a copy of a right one", { ...made }],
  ["the page's own, as a snapshot has it", defaultSharedMemoryPlatform],
  ["nothing", null],
]
test.each(WRONG)("%s is refused before anything starts", (_, limit) => {
  let starts = 0
  const start = (): Promise<never> => {
    starts++
    return Promise.reject(new Error("nobody asked for this"))
  }
  // Plain JavaScript may give anything.
  const options = { sharedMemory: limit } as RuntimeOptions
  expect(() => createRuntime(options, start)).toThrow(TypeError)
  expect([starts, runtimeAvailability().state]).toEqual([0, "free"])
})
