import type { CSSProperties } from 'react';

// A browser tab a bot's worker goes on in while nobody looks at it: out of the
// owner's sight and reach, yet still drawn. Under `display: none` a page that
// was never shown has no size, so nothing in it can be clicked. Under
// `visibility: hidden`, and at opacity 0, Chromium stops drawing it: each input
// is answered about once a second and a screenshot never is (measured on
// macOS). Barely opaque, under what is shown, it answers like a shown page.
export const UNSEEN_LIVE_STYLE: CSSProperties = { opacity: 0.001, pointerEvents: 'none', zIndex: -1 };
