/** One file and one handle. Every operation says what it returned or threw. */
let entry
let handle
const PAGE = 4096
const page = (byte) => new Uint8Array(PAGE).fill(byte)
const ops = {
  async open({ name, magic }) {
    entry = await (await navigator.storage.getDirectory()).getFileHandle(name, { create: true })
    handle = await entry.createSyncAccessHandle()
    const first = page(1)
    first.set(new TextEncoder().encode(magic))
    handle.write(first, { at: 0 })
    handle.write(page(2), { at: PAGE })
    handle.flush()
    return handle.getSize()
  },
  write: () => handle.write(page(3), { at: PAGE }),
  read() {
    const into = page(9)
    return `${handle.read(into, { at: PAGE })} bytes of ${into[0]}`
  },
  grow: () => handle.truncate(16 * PAGE),
  shrink: () => handle.truncate(PAGE),
  flush: () => handle.flush(),
  size: () => handle.getSize(),
  close: () => handle.close(),
  /** A new handle from the entry that is known, or from a new look. */
  async again({ look }) {
    if (look) entry = await (await navigator.storage.getDirectory()).getFileHandle(look)
    handle = await entry.createSyncAccessHandle()
    return "opened"
  },
}
onmessage = async ({ data: { op, args } }) => {
  try {
    const value = await ops[op](args ?? {})
    postMessage(value === undefined ? "ok" : String(value))
  } catch (error) {
    postMessage(`${error.name}: ${error.message}`)
  }
}
