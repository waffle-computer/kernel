/** Tells a tab what its page hears from the browser. */
import type { Tab, TabSystem } from "./tab.ts"

/** Answers a function that ends it. `onLeft` hears whether everything was saved when the page was left. */
export function followPage<S extends TabSystem>(
  tab: Tab<S>,
  onLeft: (isSaved: boolean) => void = () => {},
): () => void {
  const ended = new AbortController()
  const until = { signal: ended.signal }
  const look = (): void => tab.setHidden(document.hidden)
  document.addEventListener("visibilitychange", look, until)
  addEventListener("pagehide", () => onLeft(tab.leave()), until)
  // The browser kept the whole page while it showed another one.
  const back = (event: Event): void => {
    if ((event as PageTransitionEvent).persisted) look()
  }
  addEventListener("pageshow", back, until)
  look()
  return () => ended.abort()
}
