# YouTube Smart Bot

Express service for reading public YouTube uploads without OAuth, with optional Google OAuth for authenticated channel access.

## Current endpoints
- `/` service landing page
- `/health` service and configuration status
- `/auth/google` start Google OAuth
- `/oauth2callback` OAuth callback
- `/channel` fetch the authenticated channel profile and statistics
- `/videos` list recent uploads for the authenticated channel (OAuth)
- `/public-feed` list recent public uploads without Google OAuth (defaults to `@danestaniha_iran`; optionally use `?handle=CHANNEL_HANDLE`)

## Required environment variables
Set these in the hosting provider (for example Koyeb):
- `GOOGLE_CLIENT_ID`
- `GOOGLE_CLIENT_SECRET`
- `GOOGLE_REDIRECT_URI` — must exactly match the authorized redirect URI in Google Cloud Console
- `PORT` (usually supplied by the host)

Never commit real credentials or OAuth tokens.

## Public feed (no Google Cloud setup required)\nThe `/public-feed` endpoint resolves the channel handle and reads YouTube public RSS. It does not need Google OAuth credentials or a Google Cloud project. It only exposes public uploads and cannot manage or publish videos.\n\n## Google OAuth setup
Enable YouTube Data API v3 in the Google Cloud project. Configure the OAuth consent screen and add the deployed callback URL as an authorized redirect URI. The app requests the YouTube OAuth scope; the channel owner must explicitly approve it at Google's consent screen.

## Important deployment/security note
OAuth tokens are currently held in process memory. They are lost when the service restarts or redeploys. Before relying on this in production, add encrypted persistent token storage and restrict the management endpoints behind authenticated admin access. The current endpoints read channel information and uploads; they do not yet publish, edit, or delete videos.
