// Where screen rule updates come from, and who may sign them. Both are empty:
// wmux takes no update, reads no update file, and makes no request for one.
//
// Turning updates on is the project owner's decision and takes a release that
// fills in both, after:
//   - making an Ed25519 key pair and keeping the private half out of CI and the
//     repository (`node scripts/screen-rules.mjs keygen` prints how);
//   - choosing an https address that serves the signed file;
//   - saying so in PRIVACY.md, since every running app then asks that address.
// Two keys can be listed at once, to move from one to the next.

/** Public keys by id: the raw 32 bytes, base64url. */
export const SCREEN_RULES_KEYS: Readonly<Record<string, string>> = {};
/** The https address of the signed update. */
export const SCREEN_RULES_URL: string | null = null;
