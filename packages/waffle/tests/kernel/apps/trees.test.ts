import { expect, test } from "bun:test"
import { Signal } from "../core.ts"
import { isInRust } from "../core/files.ts"
import { boot } from "./one-file/world.ts"
import { ownCore } from "./own-core.ts"
import { endApp } from "./trees.ts"

test.skipIf(!isInRust())(
  "an unfinished request to signal an app is never tried on another core",
  async () => {
    const options = ownCore(
      (Base) =>
        class extends Base {
          override endApp(): undefined {
            return undefined
          }
        },
    )
    const { kernel } = await boot(options)
    expect(() => endApp(kernel, 1, Signal.KILL)).toThrow("Rust could not signal program tree")
  },
)
