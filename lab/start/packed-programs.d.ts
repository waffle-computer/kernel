/** Made by the server that serves the page, from what `pack.ts` wrote. */
declare module "packed-programs" {
  const programs: readonly import("./programs.ts").PackedProgram[]
  export default programs
}
