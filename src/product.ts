/**
 * What an installer has to know about StitchMux before it is on a machine: where its releases are,
 * whose signature they carry and which command answers for it. Data only, so a screen can import it.
 *
 * The release keys are written here and nowhere else: `src/release/trust.ts` reads them for updates
 * and `scripts/installer/build.ts` builds them into `install.sh`. One signs, the other is the spare: a
 * machine that already trusts both takes a release signed with either, so losing the signing key does
 * not strand it. How to change over is in `docs/architecture/installation.md`.
 */
export const product = {
  id: 'stitchmux',
  label: 'StitchMux',
  repository: 'max-listov/stitchmux',
  command: 'stitchmux',
  /** Ed25519 public keys, SPKI PEM by key id. `RELEASE_KEY_ID` names the one that signs. */
  publicKeys: {
    'stitchmux-2026-11': `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEA+gAgiNI/IuwkchEFCcyvQQf8RnNUWccBUyIebaJEu9E=
-----END PUBLIC KEY-----
`,
    'stitchmux-2026-12': `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAW8jbxbAXrTKgLQnzBGpLmjd1AxEvw11ZooUsHth5TDw=
-----END PUBLIC KEY-----
`,
  },
} as const;
