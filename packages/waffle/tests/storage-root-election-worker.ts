import { ensureStorageRoot } from "../vfs/diskfs/opfs-layout.js"
import {
  ElectionCall,
  type ElectionReply,
  type ElectionRequest,
} from "./fixtures/storage-root-election.js"

/** One page of an election race: elects a storage root each time it is told to, and names it. */
let held: FileSystemSyncAccessHandle | undefined

async function answer(request: ElectionRequest): Promise<ElectionReply> {
  if (request.call === ElectionCall.Elect) {
    const { disks } = await ensureStorageRoot("election")
    return { disks }
  }
  held?.close()
  held = undefined
  if (request.call === ElectionCall.Hold) held = await openFileBelow(request.directory)
  return {}
}

/** Open a file where a volume in `directory` has its own. */
async function openFileBelow(directory: string): Promise<FileSystemSyncAccessHandle> {
  const opfs = await navigator.storage.getDirectory()
  const left = await opfs.getDirectoryHandle(directory, { create: true })
  const volume = await left.getDirectoryHandle("volume", { create: true })
  const file = await volume.getFileHandle("meta", { create: true })
  return file.createSyncAccessHandle()
}

addEventListener("message", ({ data }: MessageEvent<ElectionRequest>) => {
  answer(data).then(
    (reply) => postMessage(reply),
    (error: unknown) => postMessage({ error: String(error) } satisfies ElectionReply),
  )
})
