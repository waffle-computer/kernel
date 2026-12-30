/** What a page must still do once a suite is through with it. */
import type { KernelPage } from "../runner/kernel-page.ts"

/** Nothing when it is right. */
export async function afterwards(page: KernelPage): Promise<string> {
  const { out } = await page.sh("clear >/dev/null; echo alive")
  const processes = await page.call<number>("processesLeft")
  const wrong = await page.call<readonly string[]>("pageAudit")
  return wrong
    .concat(
      out === "alive\n" ? [] : `the shell printed ${JSON.stringify(out)}`,
      processes === 0 ? [] : `${processes} processes are left`,
    )
    .join("\n")
}
