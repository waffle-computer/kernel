/** What only a Worker itself can tell. A command begins in any idle one, so whoever asks for what it did there asks all. */
import type { KernelPage } from "../runner/kernel-page.ts"

/** The answer of each Worker to this operation. */
export async function fromAll<T>(page: KernelPage, op: string): Promise<readonly T[]> {
  const count = await page.call<number>("workers")
  return Promise.all(Array.from({ length: count }, (_, number) => page.call<T>("on", number, op)))
}
/** What they have said about their programs. */
export const saidByAll = async (page: KernelPage): Promise<string> =>
  (await fromAll<string>(page, "diagnostics")).join("")
