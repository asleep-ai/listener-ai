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

## Internal acceptance

On each signed device, check denial and grant, start from cold launch, lock
the screen for at least one minute, unlock, stop, replay and relaunch. On
Android also stop from the foreground-service notification. Check interruption
and repeat start/stop, VoiceOver or TalkBack navigation and large text.
With approved test credentials and synthetic speech, verify a meeting over five
minutes, search, share destinations, Drive round trip with desktop, and that
a second sync preserves PC edits and tombstones. Keep paid calls and external
writes separate from offline CI.
