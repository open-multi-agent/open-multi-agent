// Decides from the environment whether a macOS build is signed and notarized.
// The packaging config calls it; a build without credentials is an ad-hoc
// signed development build instead of a failure.

export interface SigningPlan {
  /** Sign with the Developer ID certificate in `CSC_LINK`. Otherwise the app is signed ad hoc. */
  readonly sign: boolean
  /** Send the signed app to Apple's notary service and staple the ticket. */
  readonly notarize: boolean
  /** One line per decision, for the build log. */
  readonly notes: readonly string[]
}

/** Certificate variables electron-builder reads. CI fills them from the `APPLE_SIGNING_CERTIFICATE_*` secrets. */
export const SIGNING_VARIABLES = ['CSC_LINK', 'CSC_KEY_PASSWORD'] as const
/** Notarization variables electron-builder reads; the CI secrets have the same names. */
export const NOTARIZATION_VARIABLES = ['APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID'] as const

export function signingPlan(env: Readonly<Record<string, string | undefined>>): SigningPlan {
  const missing = (names: readonly string[]) => names.filter((name) => !env[name])
  if (env.OMA_DESKTOP_UNSIGNED === '1') {
    return { sign: false, notarize: false, notes: ['OMA_DESKTOP_UNSIGNED=1: building an ad-hoc signed development app.'] }
  }
  const missingSigning = missing(SIGNING_VARIABLES)
  if (missingSigning.length > 0) {
    return {
      sign: false,
      notarize: false,
      notes: [`Not signing: ${missingSigning.join(', ')} not set. Building an ad-hoc signed development app, which is also not notarized.`],
    }
  }
  const missingNotarization = missing(NOTARIZATION_VARIABLES)
  if (missingNotarization.length > 0) {
    return {
      sign: true,
      notarize: false,
      notes: ['Signing with the Developer ID certificate.', `Not notarizing: ${missingNotarization.join(', ')} not set.`],
    }
  }
  return { sign: true, notarize: true, notes: ['Signing with the Developer ID certificate.', 'Notarizing with Apple and stapling the ticket.'] }
}
