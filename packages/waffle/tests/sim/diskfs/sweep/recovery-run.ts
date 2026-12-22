import { NodeKinds } from "../../../../core/node-kinds.js"
import { DiskfsDriver } from "../../../../vfs/diskfs/engine.js"
import { checkCrashImage } from "../oracle/checker.js"
import { nameOf, TestVolume } from "../oracle/harness.js"
import type { MountVolume } from "../oracle/recovery.js"
import { WrongKind, type SweepSetup } from "./answer-sweep.js"
import { openSwept } from "./sweep-driver.js"
import { SweptSide, type ListedCall, type SweepInput, type SweepNote } from "./sweep-input.js"

const NEVER_ANSWERED: ReadonlySet<WrongKind> = new Set([
  WrongKind.UNANSWERED,
  WrongKind.DONE_BUT_UNANSWERED,
])

/** What a run told the sweep. */
export interface Ran {
  /** The check that failed. */
  readonly failed: string | undefined
  readonly detail?: string
  readonly notes: readonly SweepNote[]
}

/** A saved volume with something of each kind, and with what a crash leaves to clean up. */
async function crashedVolume(): Promise<TestVolume> {
  const volume = await TestVolume.format()
  const { volume: recorded } = volume
  await volume.create("p", 1n, NodeKinds.DIRECTORY)
  await volume.write(await volume.create("a"), new Uint8Array(300).fill(1))
  const open = await volume.create("open")
  volume.driver.retainOpen(open)
  await volume.unlink("open")
  await recorded.appendFileStage(await recorded.openFileStage(), new Uint8Array(9000).fill(2))
  await recorded.replaceSymlinkWithReceipt(1n, nameOf("l"), nameOf("a"), { opId: "link" })
  await recorded.commitCompleteFile(new Uint8Array(9000).fill(3), 1n, nameOf("b"), { opId: "b" })
  return volume
}

/**
 * Check what a crash leaves, as every run of the suites does, and let the mount of the copy answer
 * wrongly. No clock runs here, so a check without an answer would never end. A run of a suite does.
 */
export async function runRecovery({ plan }: SweepInput): Promise<Ran> {
  const volume = await crashedVolume()
  const notes: SweepNote[] = []
  const setup: SweepSetup = {
    plan,
    heard: ({ wrongs, ...call }) => {
      const ending = wrongs.filter(({ kind }) => !NEVER_ANSWERED.has(kind))
      const listed: ListedCall = { ...call, wrongs: ending, life: 0, side: SweptSide.RECOVERY }
      notes.push({ heard: JSON.stringify(listed) })
    },
    answered: (isWrong) => notes.push({ answered: isWrong }),
  }
  const image = await volume.disk.crashImage()
  const mount: MountVolume = (disk) =>
    openSwept(setup, () => DiskfsDriver.open(disk, { formatIfEmpty: false, autoGc: false }))
  const check = checkCrashImage(volume.history, image, { mount })
  const outcome = await check.then(
    ({ violations: [first] }) => ({ failed: first?.property, detail: first?.detail }),
    (error: unknown) => ({ failed: "an error", detail: String(error) }),
  )
  return { ...outcome, notes }
}
