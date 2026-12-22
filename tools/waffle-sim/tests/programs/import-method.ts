/** An archive reader, as its name in a program looks like the start of an `import()`. */
export class Archive {
  import(source: string): string {
    return `read ${source}`
  }
}
