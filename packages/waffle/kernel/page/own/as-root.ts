/** What the page does in the files for the system itself. */
import type { Files } from "../../core.ts"
import type { LastCalls } from "./last-calls.ts"
import { KernelError } from "./process.ts"

export class AsRoot {
  constructor(
    readonly files: Files,
    private readonly lastCalls: LastCalls,
  ) {}

  /** `step` is done again until it need not wait, so it must do nothing before that. Its errno is thrown, with `what` in the text. */
  async act(what: string, step: () => number): Promise<number> {
    const { files, lastCalls } = this
    const result = await files.patient(
      lastCalls.step(() => {
        files.actFor(0, 0)
        return step()
      }),
    )
    if (result < 0) throw new KernelError(-result, what)
    return result
  }
  /** `work` with an open file or directory, which is closed afterwards whatever happens. */
  async using<T>(
    what: string,
    open: () => number,
    work: (handle: number) => Promise<T>,
  ): Promise<T> {
    const handle = await this.act(what, open)
    try {
      return await work(handle)
    } finally {
      await this.act(what, () => this.files.close(handle))
    }
  }
}
