/**
 * The audio half of a program Worker, loaded only for an image that has or imports the service.
 * `waffle()` builds this entry as one file with its own copy of what it shares with the Worker.
 */
export { prepareAudio } from "./prepare-audio.js"
export { realmState } from "../worker/realm-state.js"
