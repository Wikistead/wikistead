// The one part of jsdom the importer uses. The package ships no types.
declare module 'jsdom' {
  export class JSDOM {
    constructor(html?: string)
    readonly window: { DOMParser: new () => DOMParser }
  }
}
