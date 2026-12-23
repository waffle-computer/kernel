/** Calls that the new kernel doesn't have yet. They have main's types already, so that other code can be compiled against them. */
export class NotBuiltYet extends Error {
  constructor(readonly call: string) {
    super(`${call} is not built yet`)
  }
}
export const notBuilt = (call: string) => (): never => {
  throw new NotBuiltYet(call)
}
/** The same for a call that answers with a promise. */
export const notBuiltLater = (call: string) => (): Promise<never> =>
  Promise.reject(new NotBuiltYet(call))
/** An option that would do nothing is an error too, so that nobody relies on it. */
export function refuse<Options extends object>(
  options: Options,
  missing: readonly (keyof Options & string)[],
): void {
  const asked = missing.find((name) => options[name] !== undefined)
  if (asked) throw new NotBuiltYet(`option ${asked}`)
}
