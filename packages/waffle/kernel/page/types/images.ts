/** Whole volumes of a page. */
export interface ImagesApi {
  /**
   * Erase the root volume `name` (a `filesystem: { storage: "opfs", name }` root) when its mount
   * fails `CORRUPT_DISK`, so the next boot formats it fresh. Takes the workspace lock without
   * waiting (`EBUSY` while anything holds it). A volume that mounts fails `EINVAL`; a newer build's
   * volume fails `UNSUPPORTED_FORMAT`. A volume that does not exist resolves. Checks the OPFS root
   * before each attempt to delete: if it has changed, fails `OWNER_LOST`, and the page needs a
   * reload. Fails `ENOTSUP` without OPFS volumes.
   */
  eraseCorrupt(name: string): Promise<void>
}
