# Listener.AI mobile

Expo SDK 58, React Native, iOS and Android. Run commands in this directory with
Node 24 and pnpm 12. The nested workspace keeps native dependencies out of the
Electron installation and npm CLI. Metro reads the shared meeting model in
`packages/core` and the desktop report formatter, cutoff rules and Gemini model
defaults directly from the repository. Keep the full checkout for EAS builds.

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm test
pnpm exec expo export --platform all
```

Build from a clean commit with `pnpm build:preview` on the linked EAS project
`@asleep_ai/listener-ai`. Both platforms use `ai.asleep.listener`. Internal
builds require native modules and microphone background modes. Expo Go cannot
verify those contracts. Mobile releases have their own version and EAS profiles.
The root release workflow only publishes the desktop and CLI products.

## Data and integrations

- Start a recording after obtaining participants' consent. Stop and save, then
  play it back. Recordings live in app documents, reports in local SQLite.
  Startup checks for unindexed files. An interrupted M4A may be unplayable.
  Removing the app can destroy local recordings. There is no automatic upload.
- Enter personal provider credentials in Settings. They use SecureStore.
  Transcribe and summarize sends the selected recording to Gemini Files and
  the transcript to the summary model. Billing is on that key. Keep the app
  active for processing. Retry resumes from completed segments in SQLite.
- Share report, Notion and Slack send the title and report only. Configure a
  Notion integration with access to the destination database or a Slack
  incoming webhook. Each confirmed action creates a new page or message.
- For Drive, register native OAuth clients in the desktop Google Cloud project.
  Use the app ID above and Android signing certificate SHA-1. Supply the public
  iOS client ID as EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID before building so the
  matching reversed callback scheme is included. Never embed a desktop secret.
  The native client requests drive.file. Verify a desktop-created folder is
  visible before uploading. Sign-in alone does not establish file visibility.
- Connect and sync to read desktop v2 meetings in memory. Download audio on
  demand into the OS cache. Sign-out clears the displayed library. Cached audio
  may remain until the OS evicts it. To publish one transcribed recording,
  open its local detail and confirm Upload to Drive. Existing folders win.
  Share published reports from the refreshed Drive tab to respect desktop cutoffs.
  Mobile never mirrors deletions to the phone, overwrites PC edits or syncs
  local credentials. A failed upload may leave a hidden staging folder.

## Import credentials from the desktop

1. Save changes on the desktop, then open Settings → Integrations → Copy mobile settings. Confirm only on a trusted device. The JSON contains unmasked saved values. Clipboard history and synced devices may retain copies. For Android without a shared clipboard, transfer the text using a trusted password manager’s encrypted note. Avoid messaging services and clear the clipboard after use.
2. With the text on your phone’s clipboard, open Settings → Import from clipboard. The app reads text only on request. Check the masked fields and select any existing values you want to replace.
3. Tap Apply selected, then Save settings. Cancel to discard the draft. Missing fields keep their current values. Google sign-in is separate.

The importer accepts desktop JSON (`geminiApiKey`, `notionApiKey`, `notionDatabaseId`, `slackWebhookUrl`), corresponding `KEY=value` lines (`GEMINI_API_KEY`, `NOTION_API_KEY`, `NOTION_DATABASE_ID`, `SLACK_WEBHOOK_URL`), or a single recognized value. Copy a Notion database link to extract its ID. A malformed or ambiguous import leaves the form unchanged. Use the individual fields for unsupported formats.

## Internal acceptance

On each signed device, check denial and grant, start from cold launch, lock
the screen for at least one minute, unlock, stop, replay and relaunch. On
Android also stop from the foreground-service notification. Check interruption
and repeat start/stop, VoiceOver or TalkBack navigation and large text.
With approved test credentials and synthetic speech, verify a meeting over five
minutes, search, share destinations, Drive round trip with desktop, and that
a second sync preserves PC edits and tombstones. Keep paid calls and external
writes separate from offline CI.
