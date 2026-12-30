/** For tests that end a Worker at each step, while another build of the core may recover what it leaves. */
import { CORE_MODULES } from "../places.ts"
import { Core } from "./builds.ts"

/**
 * The build of the Worker that ends. The plain one can't be stopped, so with that selected it is the checked one, where
 * `LAB_CORE_MODULES` has it. Undefined where nothing can be stopped.
 */
export function buildWithSteps(selected: Core): Core | undefined {
  if (selected === Core.TYPESCRIPT) return undefined
  if (selected !== Core.RUST) return selected
  return CORE_MODULES === "" ? undefined : Core.CHECKED
}
