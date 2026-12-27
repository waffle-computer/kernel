/**
 * Names of what is known to be wrong and not repaired yet, see `disk/known.ts` and `parts/terminal/known.ts`. A run can meet one of
 * these, or a rare state that only another suite asks for.
 */
export const isKnown = (state: string): boolean => state.startsWith("known.")
