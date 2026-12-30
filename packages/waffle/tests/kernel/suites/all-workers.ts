/** What only a Worker itself can tell. A command begins in any idle one, so whoever asks for what it did there asks all. */
import { MAX_WORKERS } from "../../../kernel/tables/layout.ts"
import type { KernelPage } from "../runner/kernel-page.ts"

/** Numbers can be missing, because a Worker that rests for long ends. */
const MISSING = /there is no Worker \d+ now/
/** The answer of each Worker to this operation. */
export async function fromAll<T>(page: KernelPage, op: string): Promise<readonly T[]> {
  const count = await page.call<number>("workers")
  const answers: T[] = []
  for (let number = 0; number < MAX_WORKERS && answers.length < count; number++) {
    const asked = page.call<T>("on", number, op).then((answer) => [answer])
    answers.push(...(await asked.catch(noneIfMissing)))
  }
  return answers
}
function noneIfMissing(error: unknown): [] {
  if (MISSING.test(String(error))) return []
  throw error
}
/** What they have said about their programs. */
export const saidByAll = async (page: KernelPage): Promise<string> =>
  (await fromAll<string>(page, "diagnostics")).join("")
