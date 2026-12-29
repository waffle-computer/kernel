import { afterAll, expect, test } from "bun:test"
import { chooseForFile } from "../scene.ts"
import { makeWorld } from "../world.ts"
import { Answer } from "../../../kernel/core/shared-numbers.ts"
import { boot } from "../apps/one-file/world.ts"
import { ownCore } from "../apps/own-core.ts"
import { isInRust } from "../core/files.ts"
import { requiredVolumes, volumesFor } from "../core/volume-calls.ts"

await chooseForFile(afterAll)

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
function refusedWith(work: () => number, message: string): void {
  try {
    work()
  } catch (error) {
    if (!(error instanceof Error)) throw error
    expect(error.constructor).toBe(Error)
    expect(error.message).toBe(message)
    return
  }
  throw new Error("the request unexpectedly succeeded")
}

const inRust = test.skipIf(!isInRust())
inRust("a refused mount cannot be retried in the other implementation", async () => {
  const volumes = volumesFor(await boot(refused))
  refusedWith(() => volumes.mount("/etc"), "the core did not mount /etc")
})
inRust("a refused unmount cannot be retried in the other implementation", async () => {
  const volumes = volumesFor(await boot(refused))
  refusedWith(() => volumes.unmount("/etc"), "the core did not unmount /etc")
})
inRust("a mount waits for the selected core to finish sweeping", async () => {
  const volumes = volumesFor(await boot(unswept))
  refusedWith(() => volumes.mount("/etc"), "sweeping volumes: undefined")
})

test("mounting hides a name and removing the volume brings it back", () => {
  const world = makeWorld()
  const volumes = requiredVolumes(world)
  const folder = "/open/mount"
  const before = `${folder}/covered`
  const after = `${folder}/mounted`
  world.root.mkdir(folder)
  world.root.mkdir(before)
  expect(world.root.isThere(before)).toBe(true)
  expect(volumes.mount(folder)).toBeGreaterThan(0)
  expect(world.root.isThere(before)).toBe(false)
  world.root.mkdir(after)
  expect(world.root.isThere(after)).toBe(true)
  expect(volumes.unmount(folder)).toBe(0)
  expect(world.root.isThere(after)).toBe(false)
  expect(world.root.isThere(before)).toBe(true)
})
