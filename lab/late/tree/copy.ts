/// <reference lib="webworker" />
/** Puts a ready volume where the disk Worker looks for one. */

export interface Copy { readonly copy: string; readonly name: string }
const CHUNK = 1 << 20

interface Handle { write(from: Uint8Array, options: { at: number }): number; truncate(size: number): void; flush(): void; close(): void }

const isEmpty = (bytes: Uint8Array): boolean => new Float64Array(bytes.buffer, bytes.byteOffset, bytes.length >> 3).every((word) => word === 0)

async function copy(url: string, name: string): Promise<number> {
  const root = await navigator.storage.getDirectory()
  // As the disk Worker looks for it: any file whose name begins like this.
  const entry = await root.getFileHandle(`${name}.copy`, { create: true })
  const handle = (await (entry as unknown as { createSyncAccessHandle(): Promise<Handle> }).createSyncAccessHandle())
  const response = await fetch(url)
  const reader = response.body!.getReader()
  const chunk = new Uint8Array(CHUNK)
  let filled = 0
  let at = 0
  // What is empty stays a hole, as in the file that is copied.
  const put = (): void => {
    if (!isEmpty(chunk)) handle.write(chunk.subarray(0, filled), { at })
    at += filled
    filled = 0
    chunk.fill(0)
  }
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    for (let from = 0; from < value.length; ) {
      const part = value.subarray(from, from + CHUNK - filled)
      chunk.set(part, filled)
      filled += part.length
      from += part.length
      if (filled === CHUNK) put()
    }
  }
  if (filled > 0) put()
  if (at !== Number(response.headers.get("content-length"))) throw new Error(`${at} bytes of ${response.headers.get("content-length")} came`)
  handle.truncate(at)
  handle.flush()
  handle.close()
  return at
}

addEventListener("message", (event: MessageEvent<Partial<Copy>>) => {
  const { data } = event
  if (!data.copy) return
  // The disk Worker itself, whose listener comes after this one, would take it for a volume to open.
  event.stopImmediatePropagation()
  copy(data.copy, data.name!).then((copied) => postMessage({ copied }), (error: unknown) => postMessage({ failed: String(error) }))
})
