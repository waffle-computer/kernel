import { SharedLock } from "../../../kernel/tables/shared-lock.ts"

interface Hold {
  readonly words: Int32Array
  readonly owner: number
}

/** Remain the holder until the page asks for the release. */
if (!Bun.isMainThread)
  addEventListener(
    "message",
    ({ data }: MessageEvent<Hold>) => {
      const lock = new SharedLock(data.words, data.owner)
      lock.take()
      addEventListener("message", () => lock.drop(), { once: true })
      postMessage(null)
    },
    { once: true },
  )
