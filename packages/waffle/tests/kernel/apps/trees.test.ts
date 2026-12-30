import { expect, test } from "bun:test"
import { Answer } from "../../../kernel/core/shared-numbers.ts"
import { KernelError } from "../../../kernel/tables/kernel-error.ts"
import { Errno, Signal } from "../../../kernel/tables/layout.ts"
import type { Kernel } from "../core.ts"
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

/** `trees.ts` still declares the comparison type, though it asks only what every host has. */
const booted = async () => ({ kernel: (await boot(unfinished)).kernel as Kernel })
function refused(call: () => number, what: string): void {
  try {
    call()
  } catch (error) {
    expect(error).toBeInstanceOf(KernelError)
    expect(error).toMatchObject({
      errno: Errno.IO,
      message: `Rust could not ${what}: errno ${Errno.IO}`,
    })
    return
  }
  throw new Error(`the host did not refuse to ${what}`)
}

test.skipIf(!isInRust())(
  "an unfinished request to signal an app is never tried on another core",
  async () => {
    const { kernel } = await booted()
    refused(() => endApp(kernel, 1, Signal.KILL), "signal program tree")
  },
)

test.skipIf(!isInRust())("a refused count cannot stand for the size of an app", async () => {
  const { kernel } = await booted()
  refused(() => appCount(kernel, 1), "count program tree")
})
