/** Default bounded deadline (ms) for pre-reserve companion preparation before returning `-EAGAIN`. */
export const COMPANION_PREPARE_DEADLINE_MS = 60_000

/**
 * Headroom, not a guarantee. The Worker's clock starts before the page hears of its request, so
 * the Worker still gives up first when the page takes longer than this to get to it.
 */
const DOWNLOAD_HEADROOM_MS = 15_000

/**
 * How long the page waits for `wafflify.wasm`, its automatic retry included. It is shorter than
 * the deadline of the Worker that started the download, which would leave without a reason.
 */
export const COMPANION_DOWNLOAD_LIMIT_MS = COMPANION_PREPARE_DEADLINE_MS - DOWNLOAD_HEADROOM_MS
