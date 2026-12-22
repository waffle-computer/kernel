/** A Worker's entry, which answers its owner. The words are those of `workers.test.ts`. */
const scope = globalThis as unknown as {
  onmessage: (event: MessageEvent<string>) => Promise<void>
}

function fail(): never {
  throw new Error("the Worker broke")
}

scope.onmessage = async ({ data }) => {
  if (data === "throw") fail()
  if (data !== "load") return postMessage(`echo ${data}`)
  try {
    const { answer } = await import("./late.ts")
    postMessage(answer())
  } catch (error) {
    postMessage(String(error))
  }
}
