import { SITE_CLEARED } from "../../store/disk/site-sign.ts"
import { VfsErrorCode } from "../../vfs/shared/error-code.ts"
import type { DiskTrouble } from "./disk-messages.ts"

/**
 * What the disk Worker says after a clear, or the page by itself once that Worker can't. Only a new page can start again. The first load
 * has `disk-messages.ts`, and nothing of the site's sign.
 */
export const siteCleared = (): DiskTrouble => ({
  code: VfsErrorCode.OwnerLost,
  message: SITE_CLEARED,
})
