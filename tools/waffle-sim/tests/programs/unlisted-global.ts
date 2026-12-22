/** Uses two globals that no simulated program may name. */
export const registry = new FinalizationRegistry(() => undefined)

export function load(url: string): Promise<Response> {
  return fetch(url)
}
