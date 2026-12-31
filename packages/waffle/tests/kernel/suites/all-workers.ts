/** What only a Worker itself can tell. A command begins in any idle one, so whoever asks for what it did there asks all. */
import type { KernelPage } from "../runner/kernel-page.ts"

/** The answer of each Worker to this operation. Throws when one of them doesn't give any, because nobody knows then what it has done. */
export async function fromAll<T>(page: KernelPage, op: string): Promise<readonly T[]> {
  const numbers = await page.call<readonly number[] | undefined>("workerNumbers")
  if (!numbers?.length) throw new Error("the page does not say which Workers it has")
  const asked = numbers.map((number) => page.call<T | undefined>("on", number, op))
  const answers = await Promise.all(asked)
  const silent = numbers.filter((_, i) => answers[i] === undefined)
  if (silent.length > 0) throw new Error(`no answer to ${op} from Workers ${silent.join()}`)
  return answers as readonly T[]
}
/** What they have said about their programs. */
export const saidByAll = async (page: KernelPage): Promise<string> =>
  (await fromAll<string>(page, "diagnostics")).join("")
