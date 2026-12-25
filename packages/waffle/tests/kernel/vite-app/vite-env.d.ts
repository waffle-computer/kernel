/** As `vite/client` has it. That one would change the types of all tests. */
declare module "*?worker&url" {
  const address: string
  export default address
}
