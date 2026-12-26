// What the app says about its own updates. Decided and done in main/updates.ts.

/** Why an update did not come. */
export type UpdateFail = 'offline' | 'github' | 'space' | 'place' | 'rights' | 'refused' | 'install' | 'kept'

export interface UpdateState {
  /** the version that runs */
  version: string
  /** looks for updates by itself */
  auto: boolean
  /** `never`: a build that was not released, and is not updated */
  step: 'never' | 'idle' | 'checking' | 'current' | 'downloading' | 'ready' | 'failed'
  /** the version being downloaded, or ready */
  next?: string
  fail?: UpdateFail
  /** what exactly went wrong, as it was reported */
  detail?: string
}

/** What a restart would cut into: the owner decides. */
export type RestartHold = 'sending' | 'unsaved' | 'draft'

export const releasePage = (version: string) => `https://github.com/wynn-dev/tasty-desk/releases/tag/v${version}`

const FAILED: Record<UpdateFail, [what: string, next: string]> = {
  offline: ['GitHub could not be reached.', 'Check your internet connection, then try again.'],
  github: ['GitHub did not answer as expected.', 'Try again later. The version you have goes on working.'],
  space: ['Not enough free disk space.', 'Free up about 1 GB, then try again.'],
  place: ['Tasty Desk cannot replace itself where it is.', 'Quit it, drag Tasty Desk to the Applications folder and open it from there.'],
  rights: ['Your Mac account may not replace Tasty Desk.', 'Ask someone who administers this Mac to install the new version.'],
  refused: ['The new version was refused.', 'It is not exactly what was released for Tasty Desk. Nothing was installed. Do not install it by hand either; try again later.'],
  install: ['macOS could not prepare the update.', 'Try again, or install the new version by hand from its release page.'],
  kept: ['macOS did not install the new version.', 'The old one runs, with everything as it was. Try again, or install the new version by hand from its release page.']
}

/** What each state says: first what is, then what comes of it or what to do. */
export function updateWords(s: UpdateState): [is: string, next: string] {
  switch (s.step) {
    case 'never':
      return ['A development build.', 'It does not look for updates.']
    case 'idle':
      return ['Not looked for a newer version yet.', '']
    case 'checking':
      return ['Looking for a newer version…', '']
    case 'current':
      return ['Up to date.', '']
    case 'downloading':
      return ['Downloading…', 'You can go on working.']
    case 'ready':
      return ['Ready.', 'It is installed when you quit Tasty Desk, or now: Tasty Desk then restarts for a moment.']
    case 'failed': {
      const [is, next] = FAILED[s.fail ?? 'install']
      return [is, `${next}${s.detail ? ` (${s.detail})` : ''}`]
    }
  }
}

export const HOLD_WORDS: Record<RestartHold, string> = {
  sending: 'An order, change or cancel is being sent. What has not gone out yet will not be sent, and nothing is sent twice. What came of the rest is looked up after the restart.',
  unsaved: 'An order action could not be saved to disk: after a restart, Tasty Desk has lost track of it. Check Orders and free up disk space first.',
  draft: 'An order ticket, or a price being changed in Orders or on the chart, has input that was not sent. A restart clears it.'
}
