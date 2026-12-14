/**
 * The verdict `core/preview1-abi.ts` recorded for each compiled default-launcher module. Kept apart
 * from the inspector so `proc/registry.ts` can read a verdict at exec/fork precommit without
 * loading the inspector and its signature tables before the interrupt loader does.
 */

export type DefaultLauncherAbiSummary =
  | { readonly valid: true; readonly gpu?: true }
  | { readonly valid: false; readonly reason: string }

/** Only explicitly prepared, checked module objects qualify. A cooperative registration
 * of the same object still lacks the launcher's interruptible provenance. */
export const preparedContinuations = new WeakSet<WebAssembly.Module>()

const defaultLauncherSummaries = new WeakMap<WebAssembly.Module, DefaultLauncherAbiSummary>()

/** Record the inspector's verdict for `module`; only `recordDefaultLauncherAbi` calls this. */
export function rememberDefaultLauncherAbi(
  module: WebAssembly.Module,
  summary: DefaultLauncherAbiSummary,
): void {
  defaultLauncherSummaries.set(module, summary)
}

export function defaultLauncherAbiSummary(
  module: WebAssembly.Module,
): DefaultLauncherAbiSummary | undefined {
  return defaultLauncherSummaries.get(module)
}
