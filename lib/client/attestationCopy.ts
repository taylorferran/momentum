// Mentioned's trading confirmation, word for word: Mentioned records which
// version a wallet agreed to, so the text must match the version sent.

export const TRADING_ATTESTATION_VERSION = 'attest-v1'
export type AttestationVariant = 'full' | 'compact'

export const ATTESTATION_COPY: Record<AttestationVariant, {
  title: string; intro: string; checkboxes: string[]; footer?: string; cancelLabel: string; confirmLabel: string
}> = {
  full: {
    title: 'Before you trade',
    intro: 'Mention markets only work if they’re fair. By trading, you confirm:',
    checkboxes: [
      'I’m not connected to anyone speaking in this market, including their team, crew or mods, and I can’t influence what they say.',
      'I don’t have inside knowledge of what will be said, like scripts, prepared remarks or early access to a recording.',
      'I won’t try to get a word said, including through paid messages, donations or asking a speaker directly.',
    ],
    footer: 'If a word market is manipulated, accounts involved are closed and are not guaranteed to be able to claim funds.',
    cancelLabel: 'Cancel',
    confirmLabel: 'Confirm and trade',
  },
  compact: {
    title: 'Quick check',
    intro: 'By trading, you confirm you’re not connected to anyone speaking in this market, have no inside knowledge of what will be said, and won’t try to influence it.',
    checkboxes: ['I confirm'],
    cancelLabel: 'Cancel',
    confirmLabel: 'Trade',
  },
}
