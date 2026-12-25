import type { RuntimeOptions } from "../../../runtime.ts"

/** Whole volumes of a page. */
export interface ImagesApi {
  /**
   * Erase the root volume `name` (a `filesystem: { storage: "opfs", name }` root) when its mount
   * fails `CORRUPT_DISK`, so the next boot formats it fresh. Takes the workspace lock without
   * waiting (`EBUSY` while anything holds it). A volume that mounts fails `EINVAL`; a newer build's
   * volume fails `UNSUPPORTED_FORMAT`. A volume that does not exist resolves. Checks the OPFS root
   * before each attempt to delete: if it has changed, fails `OWNER_LOST`, and the page needs a
   * reload. Fails `ENOTSUP` without OPFS volumes. `options` says where the runtime's files and
   * Workers are, for a page that also tells `createRuntime` so.
   */
  eraseCorrupt(name: string, options?: Pick<RuntimeOptions, "files" | "workers">): Promise<void>
}
