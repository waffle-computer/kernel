import { ensureStorageRoot } from "../vfs/diskfs/opfs-layout.js"

/** One page of an election race: elects a storage root each time it is told to, and names it. */
addEventListener("message", () => {
  ensureStorageRoot("election").then(
    ({ disks }) => postMessage({ disks }),
    (error: unknown) => postMessage({ error: String(error) }),
  )
})
