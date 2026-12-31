# Listener.AI application design

Use the desktop recorder as the reference for product screens. A person opening the app should be able to find the recording control, see whether capture is active, and recognize which meetings have a transcript.

The source snapshot is [the Electron renderer at 782577e](https://github.com/asleep-ai/listener-ai/tree/782577e931ffba3847c7c8b62c05615c08ef3058/renderer). Check [the current markup](renderer/index.html) alongside [the stylesheet](renderer/styles.css) and [row renderer](renderer/ui/recordings-list.ts) when changing a component. The marketing site has a separate visual identity. Mobile uses [native styles](apps/mobile/design.ts) in [App.tsx](apps/mobile/App.tsx). Desktop measurements below are CSS pixels. Mobile measurements are logical units with system font scaling.

## Surfaces and layout

| Element | Desktop reference | Mobile implementation |
| --- | --- | --- |
| Canvas | `body` uses #eef1f5, a vertical #f4f6fa to #eaedf3 gradient and faint indigo and teal highlights | Same base and vertical gradient. Omit radial highlights. Use dark status-bar content. |
| App frame | `.container` centers up to 1240 with 24 side insets. `.header` centers Listener.AI with Settings on the right. | Same maximum. Use 14 side insets on compact screens and 24 on wide screens. Respect safe areas. Keep text labels for Settings, Back and Cancel. Below 350 units per font scale, let Settings wrap as a whole. |
| Library | `.main-layout` uses a 360–440 recorder column, 24 gap and flexible list. It stacks at 760 and below. | Above 760, use 40% up to 440 for recording and 24 gap. Also require width divided by font scale above 760 and height divided by font scale above 420. Otherwise keep the start action below the scrolling list. Drive uses the full list width. |
| Panels | `.recording-section` and `.recordings-section` use white, radius 12, padding 20 vertical and 22 horizontal, 1px black at 4% and two short shadows | Same radius, edge and shadows. Recorder padding 14 compact, 20 by 22 wide. Library inset 8 plus 8 around its header. Keep rows within one panel. |
| Detail | `.transcription-content` is at most 920, with a white header, #eef2f6 separators and #fbfcfd body. Settings is a white dialog with radius 16. | Scrollable sheets up to 920, radius 12, padding 18. Preserve one continuous, selectable report and native Back navigation. |

## Type and hierarchy

Use the system sans-serif and its native fallback for each writing system. Use tabular digits for elapsed time and meeting metadata. All sizes below are size / weight.

| Role | Desktop | Mobile | Color |
| --- | --- | --- | --- |
| Wordmark | 22 / 700 | 22 / 700 | #1f2937 |
| Section or sheet title | 14–16 / 600 | 20 / 600 | #0f172a |
| Meeting title | 14 / 600 | 16 / 600, line height 22 | #0f172a |
| Metadata and preview | 12 / 400 and 13 / 400 | 13 / 400 and 14 / 400 | #5a6c7d on mobile, including placeholder text |
| Report heading and body | 15 / 600 and 14 / 400 at 1.65 | 17 / 600 and 16 / 400 at 26 | #0f172a and #1f2937 |
| Field label and input | 13 / 600 and 13 / 400 | 15 / 600 and 16 / 400 | #334155 and #0f172a |
| Recording time | 26 / 600 | 32 / 600 | #0f172a |

In the list, show title first, then date and duration, then a short report preview or a text status. Clamp the title and preview to two lines each. Keep the full title and report available in detail. Allow long labels and action groups to wrap.

## Actions and state

Use white labels on filled actions. The darker mobile fills keep normal-size white text at or above 4.5:1 across both ends of each gradient. Color follows the action, including when the same area changes from start to stop.

| Action | Desktop selector and fill | Mobile fill | Mobile radius |
| --- | --- | --- | --- |
| Start recording | `.record-button` #3aa0e0 to #2e8fd1 | #1476b6 to #1269a4 | 9 |
| Stop and save | `.record-button.recording` #ef5350 to #d23a36 | #cf3935 to #bf312d | 9 |
| Transcribe | `.transcribe-btn` #27ae60 | #16824a | 7 |
| Save settings | `.save-button` #2563eb | #2563eb | 7 |
| Playback, sharing and account actions | `.brand-button`, `.cancel-button` white with #e2e8f0 border | White with #334155 text and #e2e8f0 border | 7 |

- **Recording.** Pair the status text with an 8-unit dot. Idle is #cbd5e1. Active uses #e74c3c with #b91c1c text. Keep the centered timer and full-width stop control visible. Use a steady dot on mobile. Announce phase changes without announcing each timer tick.
- **Meetings.** Follow `.recording-item` with radius 10 and gap 12. The 8-unit ring fills green #27ae60 for a transcript. Processing uses blue and a text label. A row with audio alone still opens playback and transcription on mobile.
- **Source selector.** Use the desktop report's segmented control treatment from `.transcription-content .transcription-tabs`. Track #f1f5f9, radius 8, inset 3, gap 2. The selected tab is white with radius 6, heavier ink text and a selected accessibility state.
- **Fields.** Search uses #f8fafc. Credential fields use white. Both have a 1-unit #e2e8f0 border and radius 8. Focus turns the field white and adds the #3498db border with a 3-unit halo at 18% opacity. Preserve secure input and accessible names.
- **Interaction.** Use at least 48 units of touch height. Show keyboard focus with a 2-unit #2563eb outline. Pressed buttons move down one unit. Disabled buttons retain their shape and use muted text on #f1f5f9. Header actions stay transparent. Warnings use #92400e on #fffbeb and explain what happened.

## Verification

Run `pnpm check`, `pnpm test` and `pnpm exec expo export --platform all` in `apps/mobile`. The design tests cover text contrast, control sizes and layout thresholds. When reviewing rendered screens, check a compact phone, a tablet and enlarged text. Include a long meeting title, empty search, an audio-only row, a report with actions, settings with the keyboard open, and the active recorder. Verify that navigating or changing orientation preserves the current recording and never submits a form.
