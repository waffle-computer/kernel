/** `onmessage` hears nothing more, also of what is on its way. Firefox delivers some of that to whoever still listens to a closed port. */
export function closePort(port: MessagePort): void {
  port.onmessage = null
  port.close()
}
