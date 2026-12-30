/** Sites that start a System directly use the same files as createRuntime. */
import { coreIn } from "../../../kernel/page/system.ts"
import { BUNDLED } from "./bundled.ts"

export const pageCore = { core: coreIn(BUNDLED) }
