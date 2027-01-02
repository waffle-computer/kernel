/** The wall clock too, for a test that says what both clocks say. It has to be the first import of a test, as `still-clock.ts`. */
import { still } from "./still-clock.ts"

Date.now = () => Math.floor(still.now())
export { still }
