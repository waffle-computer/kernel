/** A system with a process number 1. `page/over.ts` has how it ends. */
import type { Runtime } from "../../../runtime.ts"
import { notBuiltLater } from "./not-built.ts"
import type { Page } from "./page.ts"

export type BootApi = Pick<Runtime, "boot">

export function bootOf(_page: Page): BootApi {
  return { boot: notBuiltLater("boot") }
}
