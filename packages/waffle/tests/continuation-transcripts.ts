import { ProcessExitKind } from "../proc/types.js"
import {
  CONTINUATION_DEADLINE_MS,
  CONTINUATION_PATH,
  type ContinuationCase,
  withContinuation,
} from "./continuation-fork-cases.js"

interface TranscriptGuest {
  /** Names the C source, the fixture and its `.expected` transcript, which is native Linux's. */
  readonly name: string
  readonly title: string
  /** What the native build links. */
  readonly nativeLibrary: string
}

/** Programs that print what they see, so their whole output is compared with Linux. */
export const transcriptGuests: readonly TranscriptGuest[] = [
  // forkpty, login_tty and daemon in real children.
  {
    name: "libc-pty-parity",
    title: "Linux pseudoterminal parity",
    nativeLibrary: "-lutil",
  },
  {
    name: "continuation-semaphores",
    title: "named semaphores across fork",
    nativeLibrary: "-pthread",
  },
]

const decoder = new TextDecoder()

export const transcriptCases: readonly ContinuationCase[] = transcriptGuests.map(
  ({ name, title }) => ({
    name: title,
    async run(host) {
      const guest = host.fixtures[name]!
      const command = { ...host, source: guest.bytes, prepared: guest.receipt }
      const { exit, stdout, stderr } = await withContinuation(command, (runtime) =>
        runtime.run(CONTINUATION_PATH, [], { deadlineMs: CONTINUATION_DEADLINE_MS }),
      )
      const transcript = decoder.decode(stdout.bytes)
      const errors = decoder.decode(stderr.bytes)
      const succeeded = exit?.kind === ProcessExitKind.EXITED && exit.code === 0 && errors === ""
      if (!succeeded || transcript !== host.transcripts[name])
        throw new Error(
          `${name} differs from Linux: ${JSON.stringify({ exit, errors })}\n${transcript}`,
        )
    },
  }),
)
