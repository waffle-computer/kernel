import { ProcessExitKind } from "../proc/types.js"
import {
  CONTINUATION_DEADLINE_MS,
  CONTINUATION_PATH,
  type ContinuationCase,
  withContinuation,
} from "./continuation-fork-cases.js"

/** Its transcript is native Linux's, so one program covers forkpty, login_tty and daemon in real children. */
export const PTY_GUEST = "libc-pty-parity"

const decoder = new TextDecoder()

export const ptyCase: ContinuationCase = {
  name: "Linux pseudoterminal parity",
  async run(host) {
    const guest = host.fixtures[PTY_GUEST]!
    const command = { ...host, source: guest.bytes, prepared: guest.receipt }
    const { exit, stdout, stderr } = await withContinuation(command, (runtime) =>
      runtime.run(CONTINUATION_PATH, [], { deadlineMs: CONTINUATION_DEADLINE_MS }),
    )
    const transcript = decoder.decode(stdout.bytes)
    const errors = decoder.decode(stderr.bytes)
    const succeeded = exit?.kind === ProcessExitKind.EXITED && exit.code === 0 && errors === ""
    if (!succeeded || transcript !== host.transcripts[PTY_GUEST])
      throw new Error(
        `${PTY_GUEST} differs from Linux: ${JSON.stringify({ exit, errors })}\n${transcript}`,
      )
  },
}
