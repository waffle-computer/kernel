/// <reference lib="webworker" />
/** The adapter of a program that shouldn't begin. Without one the program ends. */
export const BEGUN = "a program has begun"
export default (): never => {
  postMessage(BEGUN)
  throw new Error("nobody needs this program")
}
