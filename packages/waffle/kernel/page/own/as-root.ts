/** A step in the files that the page does for the system itself. */
import type { Files } from "../../core.ts"
import { KernelError } from "./process.ts"

/** `step` is done again until it need not wait, so it must do nothing before that. Its errno is thrown, with `what` in the text. */
export async function asRoot(files: Files, what: string, step: () => number): Promise<number> {
  const result = await files.patient(() => {
    files.actFor(0, 0)
    return step()
  })
  if (result < 0) throw new KernelError(-result, what)
  return result
}
/** `work` with an open file or directory, which is closed afterwards whatever happens. */
export async function withOpen<T>(
  files: Files,
  what: string,
  open: () => number,
  work: (handle: number) => Promise<T>,
): Promise<T> {
  const handle = await asRoot(files, what, open)
  try {
    return await work(handle)
  } finally {
    await asRoot(files, what, () => files.close(handle))
  }
}
