/**
 * Chromium keeps a list of the sites that store something. It writes a new one into it before it gives the first lock or the first
 * file, and waits about 50 ms for the disk. So the page has it do that while the files of the start are on their way.
 *
 * The page doesn't ask for its lock so early: whoever has asked for one before the site's data is cleared has other locks than those
 * who ask first after it. The page and its Workers would then need a reload. So this asks for a cache that
 * nobody has, which takes no lock and writes nothing that a page can see.
 */
const NEVER_THERE = "waffle-never-there"

/** Rejects never. A browser may refuse it to a page, and then the start is only as slow as without. */
export async function makeSiteEntry(
  storage: () => Pick<CacheStorage, "has"> | undefined = () => globalThis.caches,
): Promise<void> {
  try {
    await storage()?.has(NEVER_THERE)
  } catch {
    // Whatever the start needs of the browser says so itself.
  }
}
