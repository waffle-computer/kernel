// Proof that a Worker is gone: it holds a Web Lock for its whole life.
export async function holdForLife(name: string): Promise<void> {
  await new Promise<void>((held) => {
    void navigator.locks.request(name, () => {
      held()
      return new Promise(() => {})
    })
  })
}
/** Resolves once the holder is really gone, which is later than `terminate()` in some browsers. */
export const holderGone = (name: string): Promise<void> => navigator.locks.request(name, () => undefined).then(() => undefined)
