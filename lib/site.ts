// Where the trading app lives, for links from the landing page. Deployed,
// that's the app's own host (NEXT_PUBLIC_APP_URL, e.g. https://app.momentum.xyz);
// locally the app is this server's root and the landing page is /landing.
// Client-safe.

export const APP_URL = (process.env.NEXT_PUBLIC_APP_URL || '').replace(/\/$/, '') || '/'
