# YouTube Smart Bot

Express service for connecting a YouTube channel through Google OAuth.

## Current endpoints
- `/` service landing page
- `/health` service and configuration status
- `/auth/google` start Google OAuth
- `/oauth2callback` OAuth callback
- `/channel` fetch the authenticated channel profile and statistics
- `/videos` list recent uploads (optional `?limit=10`, maximum 50)

## Required environment variables
Set these in the hosting provider (for example Koyeb):
- `GOOGLE_CLIENT_ID`
- `GOOGLE_CLIENT_SECRET`
- `GOOGLE_REDIRECT_URI` — must exactly match the authorized redirect URI in Google Cloud Console
- `PORT` (usually supplied by the host)

Never commit real credentials or OAuth tokens.

## Google OAuth setup
Enable YouTube Data API v3 in the Google Cloud project. Configure the OAuth consent screen and add the deployed callback URL as an authorized redirect URI. The app requests the YouTube OAuth scope; the channel owner must explicitly approve it at Google's consent screen.

## Important deployment/security note
OAuth tokens are currently held in process memory. They are lost when the service restarts or redeploys. Before relying on this in production, add encrypted persistent token storage and restrict the management endpoints behind authenticated admin access. The current endpoints read channel information and uploads; they do not yet publish, edit, or delete videos.
