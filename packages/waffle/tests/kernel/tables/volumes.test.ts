import { expect, test } from "bun:test"
import { Answer } from "../../../kernel/core/shared-numbers.ts"
import { boot } from "../apps/one-file/world.ts"
import { ownCore } from "../apps/own-core.ts"
import { isInRust } from "../core/files.ts"
import { volumesFor } from "../core/volume-calls.ts"

const refused = ownCore(
  (Base) =>
    class extends Base {
      override tryMount(): number {
        return Answer.NOT_HERE
      }
      override tryUnmount(): number {
        return Answer.NOT_HERE
      }
    },
)
const unswept = ownCore(
  (Base) =>
    class extends Base {
      override sweep(): undefined {
        return undefined
      }
    },
)
const inRust = test.skipIf(!isInRust())
inRust("a refused mount cannot be retried in the other implementation", async () => {
  const volumes = volumesFor(await boot(refused))
  expect(() => volumes.mount("/etc")).toThrow("the core did not mount /etc")
})
inRust("a refused unmount cannot be retried in the other implementation", async () => {
  const volumes = volumesFor(await boot(refused))
  expect(() => volumes.unmount("/etc")).toThrow("the core did not unmount /etc")
})
inRust("a mount waits for the selected core to finish sweeping", async () => {
  const volumes = volumesFor(await boot(unswept))
  expect(() => volumes.mount("/etc")).toThrow("sweeping volumes")
})
