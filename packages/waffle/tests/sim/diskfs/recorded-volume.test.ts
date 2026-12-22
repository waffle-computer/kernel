import { expect, test } from "bun:test"
import type { PublicationTurn } from "../../../vfs/shared/publication.js"
import { DiskFaultKind, DiskStepKind } from "./oracle/disk-steps.js"
import { nameOf, TestVolume } from "./oracle/harness.js"

const ROOT = 1n
const BYTES = new Uint8Array(300).fill(1)

/** Publish one file as the kernel host does, inside a turn that waits for the disk afterwards. */
async function publishInTurn() {
  const volume = await TestVolume.format()
  const turn: PublicationTurn = { mayYield: false }
  const result = await volume.volume.commitCompleteFile(BYTES, ROOT, nameOf("a"), { turn })
  const promised = () => volume.history.durabilityClaim().throughMutation
  return { volume, turn, mutationSeq: result.mutationSeq, promised }
}

test("a direct publication is promised when it returns", async () => {
  const volume = await TestVolume.format()
  const { mutationSeq } = await volume.volume.commitCompleteFile(BYTES, ROOT, nameOf("a"))
  expect(volume.history.durabilityClaim().throughMutation).toBe(mutationSeq)
})

test("a publication inside a turn is promised when the turn has waited for it", async () => {
  const { turn, mutationSeq, promised } = await publishInTurn()
  expect(promised()).toBe(0n)
  expect(await turn.complete!()).toMatchObject({ throughMutation: mutationSeq })
  expect(promised()).toBe(mutationSeq)
})

test("a publication whose turn never waits is not promised", async () => {
  const { volume, promised } = await publishInTurn()
  await volume.driver.sync(0n)
  expect(promised()).toBe(0n)
})

test("a publication whose root fails to land is not promised", async () => {
  let isFaulty = false
  const volume = await TestVolume.format({
    before: async ({ kind }) =>
      isFaulty && kind === DiskStepKind.PUBLISH ? DiskFaultKind.META_FLUSH : undefined,
    reply: async () => {},
  })
  isFaulty = true
  const turn: PublicationTurn = { mayYield: false }
  await volume.volume.commitCompleteFile(BYTES, ROOT, nameOf("a"), { turn })
  await expect(turn.complete!()).rejects.toThrow("Injected")
  expect(volume.history.durabilityClaim().throughMutation).toBe(0n)
})
