import type { VfsConnection } from "../../../vfs/runtime-bridge.js"
import { VfsGuestClient } from "../../../vfs/transport/guest-client.js"
import { bytesOf, describe, type Content } from "./content.js"
import { outcomeOf, type Outcome } from "./outcome.js"

/** A program in a Worker of its own that uses the page's filesystem through its lane. */

const connected = Promise.withResolvers<VfsGuestClient>()

/** Wait for the page to send the lane. */
export function serve(scope: MessagePort): void {
  scope.onmessage = ({ data }: MessageEvent<VfsConnection>) => {
    connected.resolve(new VfsGuestClient({ ...data, doorbellPort: data.port }))
  }
}

/** Save `content` as `file` the way careful programs do, and call `saved` once it is safe. */
export function save(file: string, content: Content, saved: () => void): Promise<Outcome<void>> {
  return outcomeOf(async () => {
    const client = await connected.promise
    const draft = `/${file}.draft`
    const fd = await client.open(draft, { access: "readwrite", create: true, truncate: true })
    const bytes = bytesOf(content)
    for (let at = 0; at < bytes.length;) at += await client.write(fd, bytes.subarray(at))
    await client.sync(fd)
    await client.closeFd(fd)
    await client.rename(draft, `/${file}`)
    await client.sync()
    saved()
  })
}

/** What `file` holds now. */
export function read(file: string): Promise<Outcome<string>> {
  return outcomeOf(async () => {
    const client = await connected.promise
    const { bytes } = await client.readFile(`/${file}`)
    return describe(bytes)
  })
}

/** The program ends: it lets go of its lane, and the page may take it back. */
export async function end(): Promise<void> {
  const client = await connected.promise
  client.close()
}
