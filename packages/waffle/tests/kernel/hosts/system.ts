/**
 * What `kernel/page/own/machine.ts` starts in a site that has the core in Rust. The page that ships doesn't ask for that core yet, so
 * `runner/sites.ts` puts this in the place of `kernel/page/system.ts` there.
 */
import { System as Shipped, type SystemOptions } from "../../../kernel/page/system.ts"
import { pageCore } from "./page-core.ts"

export const System = {
  boot: (options: SystemOptions): Promise<Shipped> => Shipped.boot({ ...pageCore, ...options }),
}
