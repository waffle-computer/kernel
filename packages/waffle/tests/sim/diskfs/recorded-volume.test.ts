import { describe, expect, test } from "bun:test"
import { Errno, VfsErrnoError } from "../../../vfs/errno.js"
import type { PublicationTurn } from "../../../vfs/shared/publication.js"
import { checkLiveVolume } from "./oracle/checker.js"
import { DiskFaultKind, DiskStepKind } from "./oracle/disk-steps.js"
import { nameOf, TestVolume } from "./oracle/harness.js"
import { DiskProperty } from "./oracle/properties.js"
import { PageLedger, PageProperty } from "./page-ledger.js"
import { PageRequestKind } from "./page-requests.js"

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

/** A volume whose disk loses every root from the moment `lose` is called. */
async function losingRoots() {
  let isFaulty = false
  const volume = await TestVolume.format({
    before: async ({ kind }) =>
      isFaulty && kind === DiskStepKind.PUBLISH ? DiskFaultKind.META_FLUSH : undefined,
    reply: async () => {},
  })
  return { volume, lose: () => (isFaulty = true) }
}

test("a publication whose root fails to land is not promised", async () => {
  const { volume, lose } = await losingRoots()
  lose()
  const turn: PublicationTurn = { mayYield: false }
  await volume.volume.commitCompleteFile(BYTES, ROOT, nameOf("a"), { turn })
  await expect(turn.complete!()).rejects.toThrow("Injected")
  expect(volume.history.durabilityClaim().throughMutation).toBe(0n)
})

describe("a driver that breaks its word", () => {
  const brokenBy = ({ history }: TestVolume) => history.violations.map(({ property }) => property)

  test("it changes a name in place, and so what it is compared with", async () => {
    const volume = await TestVolume.format()
    const { driver } = volume
    const apply = driver.apply.bind(driver)
    driver.apply = (caller, tx) => {
      if ("name" in tx) tx.name[0]! += 1
      return apply(caller, tx)
    }
    await volume.create("a")
    const found = await checkLiveVolume(driver, volume.history)
    expect(found.map(({ property }) => property)).toContain(DiskProperty.REPLIES)
  })

  test("it refuses a sync that no fault stands in the way of", async () => {
    const volume = await TestVolume.format()
    volume.driver.sync = () => Promise.reject(new VfsErrnoError(Errno.EINVAL, "refused"))
    await expect(volume.volume.sync()).rejects.toThrow("refused")
    expect(brokenBy(volume)).toEqual([DiskProperty.REFUSALS])
  })

  test("it names another inode, another size or another time than the change left", async () => {
    const wrong = [{ ino: 9n }, { size: 7n }, { nlink: 2n }, { mode: 0o600 }]
    for (const fields of wrong) {
      const volume = await TestVolume.format()
      const { driver } = volume
      const apply = driver.apply.bind(driver)
      driver.apply = async (caller, tx) => {
        const applied = await apply(caller, tx)
        return { ...applied, inode: { ...applied.inode!, ...fields } }
      }
      await volume.create("a")
      expect(brokenBy(volume)).toContain(DiskProperty.REPLIES)
    }
  })
})

test("a page cannot read what the volume dropped when a sync failed", async () => {
  const { volume, lose } = await losingRoots()
  const broken: PageProperty[] = []
  const ledger = new PageLedger(volume.history, (property, holds) => {
    if (!holds) broken.push(property)
  })
  const saveAs = async (bytes: Uint8Array, operation: string) => {
    const request = { path: "a", bytes, operation, isDurable: false }
    const asked = ledger.ask({ kind: PageRequestKind.REPLACE_FILE, ...request })
    const options = { durable: false, opId: operation }
    const { mutationSeq } = await volume.volume.commitCompleteFile(
      bytes,
      ROOT,
      nameOf("a"),
      options,
    )
    asked.done({ mutation: mutationSeq })
  }
  await saveAs(BYTES, "first")
  await volume.volume.sync()
  const dropped = new Uint8Array(BYTES.byteLength).fill(2)
  await saveAs(dropped, "second")
  lose()
  await expect(volume.volume.sync()).rejects.toThrow("Injected")
  const read = () => ledger.ask({ kind: PageRequestKind.READ_FILE, path: "a" })
  read().done({ value: BYTES })
  expect(broken).toEqual([])
  read().done({ value: dropped })
  expect(broken).toEqual([PageProperty.ANSWERS])
})
