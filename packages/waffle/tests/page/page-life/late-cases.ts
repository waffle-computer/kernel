/** Programs that the page brings when somebody runs them. The suite `page-calls` runs these cases. */
import type { PageCase } from "../../kernel/page/api/case.ts"
import { lateExecCases } from "./late-exec-cases.ts"
import { lateLinkCases } from "./late-link-cases.ts"
import { lateOpenCases } from "./late-open-cases.ts"

export const lateProgramCases: readonly PageCase[] = lateExecCases.concat(
  lateLinkCases,
  lateOpenCases,
)
