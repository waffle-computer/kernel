import { expect, test } from "bun:test"
import { Answer } from "../../../kernel/core/shared-numbers.ts"
import { Signal } from "../core.ts"
import { isInRust } from "../core/files.ts"
import { boot } from "./one-file/world.ts"
import { ownCore } from "./own-core.ts"
import { appCount, endApp } from "./trees.ts"

const unfinished = ownCore(
  (Base) =>
    class extends Base {
      override endApp(): undefined {
        return undefined
      }
      override appCount(): number {
        return Answer.NOT_HERE
      }
    },
)

test.skipIf(!isInRust())(
  "an unfinished request to signal an app is never tried on another core",
  async () => {
    const { kernel } = await boot(unfinished)
    expect(() => endApp(kernel, 1, Signal.KILL)).toThrow("Rust could not signal program tree")
  },
)

test.skipIf(!isInRust())("a refused count cannot stand for the size of an app", async () => {
  const { kernel } = await boot(unfinished)
  expect(() => appCount(kernel, 1)).toThrow("Rust could not count program tree")
})
