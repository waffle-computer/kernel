/** For a tab that finds less in its volume than was saved, or that can't read all of it. */
import { LANES } from "../../packages/waffle/kernel/tables/layout.ts"
import { isDirty } from "../../packages/waffle/kernel/tables/disk.ts"
import { LockKeeper, type Tables } from "../../packages/waffle/tests/kernel/lock-keeper.ts"
import { PAGE } from "../../packages/waffle/kernel/tables/store.ts"
import { Records } from "../../packages/waffle/kernel/tabs/record.ts"
import { FileInMemory } from "../../packages/waffle/store/disk/memory-file.ts"
import { R, readRoots } from "../../packages/waffle/store/disk/root.ts"
import { patiently } from "../../packages/waffle/store/patience.ts"

/** Where the first commit is that the next mount reads. */
export function firstCommit(volume: Uint8Array): number {
  const file = new FileInMemory()
  file.write(volume, { at: 0 })
  return readRoots(file)[0]![R.LOG_BLOCK]! * PAGE
}
/** Where the first page is that has this byte everywhere. */
export async function filledPage(volume: string, value: number): Promise<number> {
  const file = await fileOf(volume)
  const bytes = new Uint8Array(await (await file.getFile()).arrayBuffer())
  for (let at = 0; at < bytes.length; at += PAGE)
    if (bytes.subarray(at, at + PAGE).every((byte) => byte === value)) return at
  throw new Error(`${volume} has no page full of ${value}`)
}
async function fileOf(volume: string): Promise<FileSystemFileHandle> {
  const records = await Records.open(() => {})
  const record = await records.find(volume)
  records.close()
  const root = await navigator.storage.getDirectory()
  for await (const [name, handle] of root.entries())
    if (record && name.startsWith(record.file)) return handle as FileSystemFileHandle
  throw new Error(`${volume} has no file`)
}
/** Takes that commit away, as if its flush had never reached the disk. Those after it are still there. No tab may have the volume. */
export async function loseCommit(volume: string): Promise<void> {
  const file = await fileOf(volume)
  // The last tab's disk Worker may still have it.
  const out = await patiently(() => file.createWritable({ keepExistingData: true }))
  const position = firstCommit(new Uint8Array(await (await file.getFile()).arrayBuffer()))
  await out.write({ type: "write", position, data: new Uint8Array(PAGE) })
  await out.close()
}

/** Tabs here never start lanes. Stand in for the absent Worker only after taking its lock. */
export function stopIfUnsaved(tables: Tables, words: Int32Array): LockKeeper | undefined {
  const worker = new LockKeeper(tables, LANES)
  if (!worker.tryTake()) return undefined
  if (isDirty(words)) return worker
  worker.drop()
  return undefined
}
