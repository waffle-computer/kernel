/** A hook at every step of the build for tests, so that one of them can end a real Worker there. There is one kernel in each Worker. */
let onStep: (() => void) | undefined

export const stepped = (): void => onStep?.()
export function whenStepped(call: (() => void) | undefined): void {
  onStep = call
}
