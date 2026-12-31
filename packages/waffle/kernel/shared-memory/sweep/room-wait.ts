/** Whoever has asked for a page needs far less than this for its turn. */
const LONGEST_MS = 2000

/**
 * How long the disk Worker has waited for pages that stay for programs, without any room in between. It is one time for all parts of a
 * save. Without a limit a save would only end once each of these programs, and the page of the browser, has given up what it no longer
 * needs. With it, whoever waits for the save hears that there is no room. The bytes stay in their buffers, and get their next try as
 * after any other failure.
 */
export class RoomWait {
  private since: number | undefined

  /** A save begins, or there was room. */
  begin(): void {
    this.since = undefined
  }
  /** Asked each time that there is none. The first time after `begin` counts as its start. */
  isTooLong(): boolean {
    const now = performance.now()
    this.since ??= now
    return now - this.since >= LONGEST_MS
  }
}
