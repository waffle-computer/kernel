import { expect, test } from "bun:test"
import { capture } from "../../../../../../kernel/page/api/tabs/terminals/capture.ts"
import {
  sharedBehind,
  shareTerminal,
} from "../../../../../../kernel/page/api/tabs/terminals/shared.ts"
import type { TerminalCheckpoint } from "../../../../../../kernel/page/types/tabs.ts"
import { collectGarbage } from "../../../../../collect-garbage.ts"
import { bytesOf, PlayedTerminal } from "./synthetic.ts"

async function abandoned(pending: Promise<undefined>, retry: boolean) {
  const terminal = new PlayedTerminal()
  const started = Promise.withResolvers<void>()
  let calls = 0
  const provider = {
    format: "pending",
    capture(): TerminalCheckpoint | Promise<undefined> {
      if (retry && ++calls === 1)
        return { at: 0, cols: 80, rows: 24, generation: 0, state: bytesOf("stale") }
      started.resolve()
      return pending
    },
  }
  const handle = shareTerminal(terminal, { checkpoint: provider, scrollbackBytes: 1 })
  terminal.print("ab")
  await handle.local.output.getReader().read()
  const shared = sharedBehind(handle)!
  const cancel = capture(shared, provider, () => {})
  await started.promise
  cancel()
  handle.local.close()
  await handle.settled
  return [new WeakRef(shared), new WeakRef(terminal)]
}

test.each([false, true])(
  "an unresolved capture releases the share on abort, retry %p",
  async (retry) => {
    const pending = Promise.withResolvers<undefined>()
    const refs = await abandoned(pending.promise, retry)
    try {
      expect(await collectGarbage(() => refs.every((ref) => !ref.deref()))).toBe(true)
    } finally {
      pending.resolve(undefined)
    }
  },
)
