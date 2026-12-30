/**
 * The name of a runtime with a page. The page has a Web Lock with that name until the runtime or the page ends, and its disk Worker has
 * one with `lifeLock(name)`. So others can tell whether somebody is still there to end that Worker. A page loads this at once.
 */
const PAGE = "page-"
export const newPageLife = (): string => PAGE + crypto.randomUUID()
export const isPageLife = (life: string): boolean => life.startsWith(PAGE)
