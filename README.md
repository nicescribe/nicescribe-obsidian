# NiceScribe for Obsidian

Transcribe audio, video, or public links and sync transcripts with timestamps, speaker labels, and saved AI summaries from [NiceScribe](https://nicescribe.com) into your Obsidian vault.

Works on both desktop and mobile (`isDesktopOnly: false`, requires Obsidian `1.13.0` or newer) using OAuth 2.1 with PKCE and Obsidian's native `requestUrl` and `SecretStorage` APIs.

Available in [Obsidian Community Plugins](https://community.obsidian.md/plugins/nicescribe), published by [NiceScribe on Obsidian Community](https://community.obsidian.md/users/nicescribe).

## Features

- **One-click OAuth 2.1 sign-in**: Connect your NiceScribe account directly from plugin settings—works on Free, Pro, and Max plans within your account's transcription quota.
- **Transcribe vault media & public links**: Upload audio (up to 100 MB) or video (up to 500 MB) files directly from your vault (via the command palette or the file explorer right-click menu) or submit a public link (YouTube, Google Drive, Dropbox, Facebook, X, or a direct media URL), choosing the spoken language and speaker labels for either, then automatically import the finished Markdown note once transcription completes. While it runs, the status bar shows what is uploading or transcribing (click it to open a file on NiceScribe), and waiting resumes after Obsidian restarts. For larger files, upload on [nicescribe.com](https://nicescribe.com).
- **Incremental transcript sync**: Pulls completed transcripts into a configurable vault folder with note properties (`duration`, `speakers`, `transcribed`, `url`, `tags`) while skipping already-synced notes so your manual edits and highlights are never overwritten.
- **Folder filtering**: Sync all transcripts, uncategorized files only, or a specific NiceScribe folder.
- **Timestamps, speakers, and AI summaries**: Toggle segment timestamps, speaker labels, and saved AI summaries (`## Summary`).
- **Search and import**: Search across your NiceScribe library from Obsidian's quick switcher modal, import a matching transcript on demand, and jump straight to the matching timestamp.

## Setup

1. In Obsidian, open **Settings → NiceScribe** and click **Connect**.
2. Sign in to [NiceScribe](https://nicescribe.com) in your browser and approve access for **NiceScribe for Obsidian**.
3. Your browser hands off back to Obsidian automatically to finish connecting.
4. Choose your target vault folder (default: `NiceScribe`) and transcript options.

## Commands

- **NiceScribe: Sync completed transcripts** (also available from the left ribbon icon)
- **NiceScribe: Search and import transcript**
- **NiceScribe: Transcribe link or file**: one dialog for a public audio or video link or an audio/video file in your vault, with language, speaker labels, and automatic note import. Right-click an audio or video file and choose **Transcribe with NiceScribe** to open it with that file selected.
- **NiceScribe: Show transcription status** (lists uploads and transcriptions in progress; works on mobile)

## Generated note format

```markdown
---
duration: "00:42:00"
speakers: 2
transcribed: 2026-12-07T13:10
url: "https://nicescribe.com/app/f/019a0000-0000-7000-8000-000000000001"
tags:
  - nicescribe
---

## Summary
...

## Transcript
[0:04] **Speaker 1:** ...
```

The note's title is its file name (default `{{date}} - {{title}}`, e.g. `2026-12-07 - Customer Interview - Alex.md`), so the body has no separate `# Title`. Audio and video extensions such as `.m4a` are left out of names, and a second note with the same name becomes `… 2.md`, `… 3.md`.

## Account & plans

A [NiceScribe](https://nicescribe.com) account is required. The plugin works on Free accounts within your monthly transcription quota; optional paid Pro and Max plans provide higher monthly allowances and longer file limits (see [NiceScribe pricing](https://nicescribe.com/pricing)).

## Network use, privacy & security

- **Remote services used**:
  - `https://nicescribe.com` — OAuth 2.1 with PKCE authentication, reading/searching/exporting your completed transcripts and saved AI summaries, submitting public links, and creating transcription jobs.
  - Presigned Cloudflare R2 upload URLs (`*.r2.cloudflarestorage.com`) — used only when you explicitly upload an audio or video file from your vault for transcription; uploads carry no NiceScribe authorization header.
- **Scopes**: Requests only `openid`, `profile`, `email`, `offline_access`, `transcripts:read`, and `transcripts:create`. The plugin cannot edit, delete, share, or modify billing settings.
- **Token storage**: Access and refresh tokens are stored locally on each device via Obsidian's `SecretStorage`—never written to `data.json` and never synced across vaults or Git repositories. Each device authorizes independently.
- **Revoking access**: Click **Disconnect** in plugin settings to remove tokens on the current device, or disconnect **NiceScribe for Obsidian** in [NiceScribe Account settings → Connected apps](https://nicescribe.com/app/account) to revoke access across all devices immediately.
- **No client-side telemetry**: The plugin contains no analytics, tracking, or telemetry. For how NiceScribe handles uploaded media and account data on its servers, see the [Privacy Policy](https://nicescribe.com/privacy) and [Terms of Service](https://nicescribe.com/terms).

## Development

```bash
npm ci
npm run lint
npm test
npm run build
```

## License

[MIT](LICENSE)
