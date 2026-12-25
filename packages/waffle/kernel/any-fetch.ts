/** `fetch`, also for a file beside a script that Node or Bun runs. A page can't read these. */
const FILE = "file:"

export async function fetchAny(href: string, init: RequestInit): Promise<Response> {
  if (!href.startsWith(FILE)) return fetch(href, init)
  const { fetchFile } = await import("#host")
  return fetchFile(href)
}
