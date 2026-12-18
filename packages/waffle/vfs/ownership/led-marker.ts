/**
 * Remembers in `localStorage` that a page led a workspace, for workspace presence. Clearing the
 * site's data removes it, so while it is there no page from before a clear can hold the workspace's
 * files. Nothing here touches OPFS: in Chromium a lookup there after a clear can leave the site's
 * OPFS failing until the browser restarts. See ADR 013.
 */
const markerName = (workspace: string): string => `waffle-presence-led:${workspace}`

/** Whether a page led `workspace` since the site's data was last cleared, as far as is known. */
export function ledBefore(workspace: string): boolean {
  try {
    return localStorage.getItem(markerName(workspace)) !== null
  } catch {
    // A page without `localStorage` listens for the quiet window on every start.
    return false
  }
}

/** Remember that this page led `workspace`. */
export function rememberLed(workspace: string): void {
  try {
    localStorage.setItem(markerName(workspace), "")
  } catch {
    // Full or refused storage costs the next start the quiet window, and nothing else.
  }
}
