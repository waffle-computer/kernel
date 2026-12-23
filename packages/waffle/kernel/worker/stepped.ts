/** A hook at every store of the fast calls, so that a test can end a real Worker there. There is one kernel in each Worker. */
let onStep: (() => void) | undefined

export const stepped = (): void => onStep?.()
export function whenStepped(call: (() => void) | undefined): void {
  onStep = call
}
