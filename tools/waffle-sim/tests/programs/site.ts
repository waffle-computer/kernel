/** A page or a Worker of a site: it takes locks, writes files and listens to the browser. */
type Held = { readonly release: () => void; readonly done: Promise<unknown> }

const held = new Map<string, Held>()
/** What happened here, in order. */
export const seen: string[] = []
/** These programs are checked with a page's types, which lack a Worker's file handles. */
interface SyncFile {
  write(bytes: Uint8Array, options: { readonly at: number }): number
}
let open: SyncFile | undefined

/** Resolves once `name` is held, or was refused. */
export function hold(name: string, options: LockOptions = {}): Promise<boolean> {
  const granted = Promise.withResolvers<boolean>()
  const released = Promise.withResolvers<void>()
  const done = navigator.locks.request(name, options, (lock) => {
    seen.push(`${name} ${lock ? "granted" : "refused"}`)
    granted.resolve(lock !== null)
    return lock ? released.promise : undefined
  })
  done.catch((error: unknown) => seen.push(`${name} lost: ${(error as DOMException).name}`))
  held.set(name, { release: released.resolve, done })
  return granted.promise
}

export async function release(name: string): Promise<void> {
  const lock = held.get(name)!
  lock.release()
  await lock.done
}

export async function holders(name: string): Promise<readonly string[]> {
  const { held: all = [] } = await navigator.locks.query()
  return all.filter((lock) => lock.name === name).map(({ clientId }) => clientId!)
}

interface WorkerFile {
  createSyncAccessHandle(): Promise<SyncFile>
}

async function fileHandle(path: string, create: boolean) {
  const [directory, name] = path.split("/") as [string, string]
  const root = await navigator.storage.getDirectory()
  const parent = await root.getDirectoryHandle(directory, { create })
  return parent.getFileHandle(name, { create })
}

export async function openFile(path: string): Promise<string> {
  try {
    const file = await fileHandle(path, true)
    open = await (file as unknown as WorkerFile).createSyncAccessHandle()
    return "opened"
  } catch (error) {
    return (error as DOMException).name
  }
}

/** Write twice, going on after a failure as careless code would. */
export function writeTwice(text: string): void {
  const bytes = new TextEncoder().encode(text)
  for (const at of [0, bytes.length]) {
    try {
      open!.write(bytes, { at })
    } catch (error) {
      seen.push((error as Error).name)
    }
  }
}

export async function readFile(path: string): Promise<string> {
  const handle = await fileHandle(path, false)
  const file = await handle.getFile()
  return new TextDecoder().decode(await file.arrayBuffer())
}

type Listed = { values(): AsyncIterable<{ readonly name: string }> }

export async function list(): Promise<readonly string[]> {
  const names: string[] = []
  const root = (await navigator.storage.getDirectory()) as unknown as Listed
  for await (const { name } of root.values()) names.push(name)
  return names
}

export async function sameRoot(): Promise<boolean> {
  const [one, two] = [navigator.storage.getDirectory(), navigator.storage.getDirectory()]
  return (await one).isSameEntry(await two)
}

/** Serve as a Worker: answer every message, so that its owner sees when it is gone. */
export function serve(scope: MessagePort): void {
  scope.onmessage = ({ data }: MessageEvent) => scope.postMessage(`heard ${String(data)}`)
}

export function talkTo(worker: Worker): void {
  worker.onmessage = ({ data }: MessageEvent) => seen.push(String(data))
  worker.postMessage("hello")
}

export function watchPage(): void {
  document.addEventListener("visibilitychange", () => seen.push(document.visibilityState))
  addEventListener("pagehide", (event) => {
    seen.push(event instanceof PageTransitionEvent && event.persisted ? "stashed" : "left")
  })
}

export function listenTo(name: string): void {
  const channel = new BroadcastChannel(name)
  channel.onmessage = ({ data }: MessageEvent) => seen.push(`${name}: ${String(data)}`)
}

export function broadcast(name: string, text: string): void {
  const channel = new BroadcastChannel(name)
  channel.postMessage(text)
  channel.close()
}

export function remember(text: string): void {
  localStorage.setItem("note", text)
}

export function recall(): string | null {
  return localStorage.getItem("note")
}
