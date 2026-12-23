/**
 * The other half of `core.ts`. Loading this file adds terminals, sockets and events to every kernel that is made afterwards,
 * so only scripts that need them load it.
 */
export { addedTo } from "../../../lab/terminals/install.ts"
