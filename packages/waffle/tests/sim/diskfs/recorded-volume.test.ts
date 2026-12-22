import { expect, test } from "bun:test"
import { Errno, VfsErrnoError } from "../../../vfs/errno.js"
import type { PublicationTurn } from "../../../vfs/shared/publication.js"
import { DiskFaultKind, DiskStepKind } from "./oracle/disk-steps.js"
import { nameOf, TestVolume } from "./oracle/harness.js"
import { DiskProperty } from "./oracle/properties.js"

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

/** A volume that installs a file it is asked for, and then says that it did not. */
async function volumeThatLeaks() {
  const target = await TestVolume.format(undefined, 10_000n)
  const { driver, volume, history } = target
  const shipped = driver.commitCompleteFile.bind(driver)
  driver.commitCompleteFile = async (bytes, parent, name) => {
    await shipped(bytes, parent, name, { durable: false })
    throw new VfsErrnoError(Errno.ENOSPC, "No room")
  }
  const install = async () => {
    await expect(volume.commitCompleteFile(BYTES, ROOT, nameOf("a"))).rejects.toThrow("No room")
  }
  return { volume, install, broken: () => history.violations.map(({ property }) => property) }
}

test("a refused request that keeps blocks is found", async () => {
  const { install, broken } = await volumeThatLeaks()
  await install()
  expect(broken()).toEqual([DiskProperty.ALLOCATION])
})

test("blocks taken while the volume also saves are not held against a refused request", async () => {
  const { volume, install, broken } = await volumeThatLeaks()
  await volume.alongside(install)
  expect(broken()).toEqual([])
})
