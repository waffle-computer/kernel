/// <reference lib="webworker" />
/** Takes from a Worker what a browser may refuse it. It has to run before the Worker's own code. */
import { Trouble } from "./trouble.ts"

const DENIED = "SecurityError"
const refusing = (error: string) => (): Promise<never> =>
  Promise.reject(new DOMException("the test refuses this", error))

function denyLocks(start: string): void {
  const { locks } = navigator
  const request = locks.request.bind(locks) as (...args: unknown[]) => Promise<unknown>
  locks.request = ((name: string, ...rest: unknown[]) =>
    name.startsWith(start) ? refusing(DENIED)() : request(name, ...rest)) as LockManager["request"]
}
function failLookup(error: string): void {
  navigator.storage.getDirectory = refusing(error)
}
const troubles: Readonly<Record<Trouble, () => void>> = {
  [Trouble.NO_DIRECTORY]: () => failLookup(DENIED),
  [Trouble.NO_HANDLES]: () => {
    delete (FileSystemFileHandle.prototype as Partial<FileSystemFileHandle>).createSyncAccessHandle
  },
  [Trouble.NO_VOLUME_LOCK]: () => denyLocks("volume:"),
  [Trouble.NO_LIFE_LOCK]: () => denyLocks("disk:"),
  [Trouble.LOOKUP_NOT_READABLE]: () => failLookup("NotReadableError"),
  [Trouble.LOOKUP_ABORTED]: () => failLookup("AbortError"),
  [Trouble.LOOKUP_NO_ROOM]: () => failLookup("QuotaExceededError"),
  [Trouble.UNREADABLE]: () => {
    FileSystemSyncAccessHandle.prototype.read = () => {
      throw new DOMException("the device fails", "InvalidStateError")
    }
  },
  [Trouble.NO_FLUSH]: () => {
    FileSystemSyncAccessHandle.prototype.flush = () => {
      throw new DOMException("the device fails", "InvalidStateError")
    }
  },
}
troubles[globalThis.name as Trouble]()
