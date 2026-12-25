/** What is known to be wrong and not repaired yet, of all suites. */
import { Known as OfTheDisk } from "./disk/known.ts"
import { Known as OfTheTerminal } from "./parts/terminal/properties.ts"

const NAMES = Object.values<string>(OfTheDisk).concat(Object.values(OfTheTerminal))
/** A run can meet one of these, or a rare state that only another suite asks for. */
export const isKnown = (state: string): boolean => NAMES.includes(state)
