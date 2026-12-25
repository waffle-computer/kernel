/**
 * Where the copies are that a program from a package needs for `fork`. The package has said it to the page, so a Worker
 * asks there when the program first forks. A message that comes unasked could be too late for a Worker that computes.
 */
import { untilAborted } from "../../core/control/until-aborted.ts"

/** To the page. A program goes by the number that the page has given it, see `late/vouched.ts`. */
export interface FilesRequest {
  readonly forkFilesOf: number
}
/** From the page, which always answers. Empty when the package said nothing. */
export interface FilesReply extends FilesRequest {
  readonly urls: readonly string[]
}

const asked = new Map<number, PromiseWithResolvers<readonly string[]>>()

/** The addresses of the usual copies and of the rest. `signal` comes when the program doesn't wait any more. */
export function forkFilesOf(program: number, signal: AbortSignal): Promise<readonly string[]> {
  const known = asked.get(program)
  if (known) return untilAborted(known.promise, signal)
  const answer = Promise.withResolvers<readonly string[]>()
  asked.set(program, answer)
  postMessage({ forkFilesOf: program } satisfies FilesRequest)
  return untilAborted(answer.promise, signal)
}
/** For the Worker's `onmessage`. The next fork that needs a file asks again, because a new package can say something else. */
export function takeForkFiles({ forkFilesOf: program, urls }: FilesReply): void {
  asked.get(program)?.resolve(urls)
  asked.delete(program)
}
