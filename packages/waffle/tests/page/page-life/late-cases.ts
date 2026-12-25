/** Programs that the page brings when somebody runs them. The suite `page-calls` runs these cases. */
import type { PageCase } from "../../kernel/page/api/case.ts"
import { lateExecCases } from "./late-exec-cases.ts"
import { lateLinkCases } from "./late-link-cases.ts"
import { lateOpenCases } from "./late-open-cases.ts"
import type { LateCase } from "./late-tools.ts"

const ALL = lateExecCases.concat(lateLinkCases, lateOpenCases)
const isKnown = (one: LateCase): one is LateCase & { readonly known: string } =>
  one.known !== undefined

export const lateProgramCases: readonly PageCase[] = ALL.filter((one) => !isKnown(one))
export const lateKnownCases = ALL.filter(isKnown)
