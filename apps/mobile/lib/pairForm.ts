// What the pairing form sends.

export interface PairForm {
  /** the address and code are typed in, instead of a link */
  manual: boolean
  link: string
  url: string
  code: string
  name: string
}

/** A scanned link is the one to use, whatever the form was showing. */
export const pairWith = (f: PairForm, scanned?: string) =>
  scanned === undefined && f.manual ? { url: f.url, code: f.code, name: f.name } : { link: scanned ?? f.link, name: f.name }
