### Fixed

- **A bot whose Claude sign-in expired now says so and offers Sign in.** "Failed to authenticate: OAuth session expired and could not be refreshed" (and a refused sign-in) used to show as a raw error while the bot kept retrying. The bot now stops at the first such failure, its chat line reads "<bot> is signed out of Claude" with a Sign in button for that bot's account, and its Bots page shows the same Sign in fix.
