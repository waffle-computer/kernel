/// <reference lib="webworker" />
/** The adapter of a program that shouldn't begin. Without one the program ends. */
export default (): never => {
  postMessage("a program has begun")
  throw new Error("nobody needs this program")
}
