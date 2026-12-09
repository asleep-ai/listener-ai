import { test, expect } from '@playwright/test';
import type { Page } from 'playwright';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ReusableApp } from './support/reusable-app';

// Settings cases share one hidden app with isolated fixture data and credentials.
// LISTENER_E2E_SHOTS=<dir> opts into a separate fresh app for visual evidence.
const settingsApp = new ReusableApp('settings');
test.afterAll(async () => settingsApp.close());

type Session = {
  window: Page;
  configPath: string;
  readConfig: () => Record<string, unknown>;
};

async function withSettings(
  config: Record<string, unknown>,
  run: (session: Session) => Promise<void>,
  fixture = settingsApp,
): Promise<void> {
  const dataDir = fixture.seed(config);
  const configPath = join(dataDir, 'config.json');
  const { app: electronApp, page: window } = await fixture.start();
  try {
    const windows = await electronApp.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().map((w) => ({
        visible: w.isVisible(),
        focused: w.isFocused(),
        devTools: w.webContents.isDevToolsOpened(),
      })),
    );
    expect(windows).toHaveLength(1);
    for (const state of windows) {
      expect(state).toEqual({ visible: false, focused: false, devTools: false });
    }
    await window.waitForLoadState('domcontentloaded');
    await expect(window.locator('#loadingIndicator')).toBeHidden();
    await run({
      window,
      configPath,
      readConfig: () => JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>,
    });
  } finally {
    await fixture.finish();
  }
}

async function openSettings(window: Page): Promise<void> {
  await window.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(window.locator('#configModal')).toBeVisible();
}

const dialog = (window: Page) => window.locator('#configModal');

// The slot that shows a credential's input, or null while it is hidden.
const slotOf = (window: Page, credential: string) =>
  window.evaluate((provider) => {
    const block = document.querySelector<HTMLElement>(
      `.config-credential[data-provider="${provider}"]`,
    );
    if (!block || block.hidden) return null;
    return block.closest<HTMLElement>('[data-credential-slot]')?.dataset.credentialSlot ?? null;
  }, credential);

const placement = async (window: Page) => ({
  gemini: await slotOf(window, 'gemini'),
  chatgpt: await slotOf(window, 'chatgpt'),
  openai: await slotOf(window, 'openai'),
  soniox: await slotOf(window, 'soniox'),
});

test('each credential sits beside the first feature that uses it', async () => {
  await withSettings(
    {
      aiProvider: 'chatgpt',
      transcriptionProvider: 'gemini',
      liveSttProvider: 'chunked',
      geminiApiKey: 'gemini-e2e',
      openaiApiKey: 'sk-e2e-unused',
    },
    async ({ window, readConfig }) => {
      await openSettings(window);
      // Summaries on the ChatGPT plan, recordings on Gemini, and 12s chunked
      // captions through the same Gemini backend.
      await expect
        .poll(() => placement(window))
        .toEqual({
          gemini: 'transcription',
          chatgpt: 'summary',
          openai: null,
          soniox: null,
        });
      await expect(window.locator('#chatgptUsage')).toHaveText(
        'Used for summaries and Ask Listener.',
      );
      await expect(window.locator('#geminiUsage')).toHaveText(
        'Used for transcribing recordings and live captions.',
      );
      await expect(window.locator('#geminiApiKey')).toHaveValue('gemini-e2e');
      await expect(window.locator('#config-pane-summary #chatgptLogin')).toBeVisible();

      // Model fields sit beside the choice that runs them.
      const transcriptionPane = window.locator('#config-pane-transcription');
      const summaryPane = window.locator('#config-pane-summary');
      for (const id of ['geminiFlashModelSelect', 'openaiTranscriptionModelSelect']) {
        await expect(transcriptionPane.locator(`#${id}`)).toHaveCount(1);
      }
      for (const id of ['geminiModelSelect', 'geminiThinkingLevel', 'chatgptModelSelect']) {
        await expect(summaryPane.locator(`#${id}`)).toHaveCount(1);
      }
      await expect(summaryPane.locator('#summaryPrompt')).toHaveCount(1);
      // Only the running provider's model shows: ChatGPT summaries, Gemini files.
      await expect(window.locator('#chatgptModelSelect')).toBeVisible();
      await expect(window.locator('#geminiModelSelect')).toBeHidden();
      await expect(window.locator('#geminiThinkingLevel')).toBeHidden();

      await window.getByRole('tab', { name: 'Transcription', exact: true }).click();
      await expect(window.locator('#geminiApiKey')).toBeVisible();
      await expect(window.locator('#geminiFlashModelSelect')).toBeVisible();
      await expect(window.locator('#openaiTranscriptionModelSelect')).toBeHidden();
      // Live captions reuse the key placed in Recorded files: a note, not a
      // second input, whose link focuses the one input.
      const liveRefs = window.locator('[data-credential-slot="live"] .config-credential-ref');
      await expect(liveRefs).toHaveText('Uses the Gemini API key in Recorded files.');
      await expect(liveRefs.locator('[aria-live], [role="status"]')).toHaveCount(0);
      await window.locator('#geminiFlashModelSelect').focus();
      await liveRefs.getByRole('button', { name: 'Gemini API key in Recorded files' }).click();
      await expect(window.locator('#geminiApiKey')).toBeFocused();
      await expect(dialog(window).locator('#geminiApiKey')).toHaveCount(1);

      // Auto under ChatGPT transcribes nothing, so Gemini is no longer used.
      await window.locator('#transcriptionProvider').selectOption('auto');
      await expect(window.locator('#transcriptionProviderNotice')).toContainText(
        'ChatGPT sign-in cannot transcribe audio',
      );
      await expect(window.locator('#geminiFlashModelSelect')).toBeHidden();
      await expect(window.locator('#openaiTranscriptionModelSelect')).toBeHidden();
      await expect(window.locator('#geminiApiKey')).toBeHidden();
      await expect(liveRefs).toBeHidden();

      // Gemini Live brings the key back, now in Live captions.
      await window.locator('#liveSttProvider').selectOption('gemini');
      await expect.poll(() => slotOf(window, 'gemini')).toBe('live');
      await expect(window.locator('#geminiApiKey')).toBeVisible();
      await expect(window.locator('#geminiUsage')).toHaveText('Used for live captions.');

      // OpenAI files with OpenAI Realtime: the key sits in Recorded files and
      // Live captions points at it; Gemini Live stays the live fallback.
      await window.locator('#transcriptionProvider').selectOption('openai');
      await window.locator('#liveSttProvider').selectOption('openai');
      await expect
        .poll(() => placement(window))
        .toEqual({
          gemini: 'live',
          chatgpt: 'summary',
          openai: 'transcription',
          soniox: null,
        });
      await expect(window.locator('#openaiApiKey')).toHaveValue('sk-e2e-unused');
      await expect(liveRefs).toHaveText('Uses the OpenAI API key in Recorded files.');
      // The service live captions run on comes before the fallback's key.
      await expect
        .poll(() =>
          window
            .locator('[data-credential-slot="live"] > :not([hidden])')
            .evaluateAll((els) =>
              els.map(
                (el) =>
                  (el as HTMLElement).dataset.credentialRef ?? (el as HTMLElement).dataset.provider,
              ),
            ),
        )
        .toEqual(['openai', 'gemini']);

      // Gemini summaries: the Gemini key moves to Summary and ChatGPT goes away.
      await window.getByRole('tab', { name: /Summary/ }).click();
      await window.locator('#aiProvider').selectOption('gemini');
      await expect
        .poll(() => placement(window))
        .toEqual({
          gemini: 'summary',
          chatgpt: null,
          openai: 'transcription',
          soniox: null,
        });
      await expect(window.locator('#geminiApiKey')).toBeVisible();
      await expect(window.locator('#geminiModelSelect')).toBeVisible();
      await expect(window.locator('#geminiThinkingLevel')).toBeVisible();
      await expect(window.locator('#chatgptModelSelect')).toBeHidden();
      await expect(window.locator('#geminiUsage')).toHaveText(
        'Used for summaries and Ask Listener and live captions when the chosen live provider is unavailable.',
      );
      await window.getByRole('tab', { name: 'Transcription', exact: true }).click();
      await expect(window.locator('#openaiTranscriptionModelSelect')).toBeVisible();
      // The Gemini Flash model still translates live captions for Gemini summaries.
      await expect(window.locator('#geminiFlashModelSelect')).toBeVisible();
      await expect(liveRefs).toHaveText([
        'Uses the OpenAI API key in Recorded files.',
        'Uses the Gemini API key in Summary.',
      ]);

      // Soniox files: its key appears in Recorded files.
      await window.locator('#transcriptionProvider').selectOption('soniox');
      await expect.poll(() => slotOf(window, 'soniox')).toBe('transcription');
      await expect(window.locator('#sonioxApiKey')).toBeVisible();

      // Unused keys are hidden but kept: Save does not drop or blank them.
      await window.locator('#transcriptionProvider').selectOption('gemini');
      await window.locator('#liveSttProvider').selectOption('gemini');
      await expect
        .poll(() => placement(window))
        .toEqual({
          gemini: 'summary',
          chatgpt: null,
          openai: null,
          soniox: null,
        });
      await window.locator('#saveConfig').click();
      await expect(dialog(window)).toBeHidden();
      const saved = readConfig();
      expect(saved.openaiApiKey).toBe('sk-e2e-unused');
      expect(saved.geminiApiKey).toBe('gemini-e2e');
      expect(saved.aiProvider).toBe('gemini');
    },
  );
});

test('tabs follow the ARIA keyboard model and the shortcut field does not trap focus', async () => {
  await withSettings({ aiProvider: 'gemini', geminiApiKey: 'gemini-e2e' }, async ({ window }) => {
    await openSettings(window);
    const tabs = dialog(window).getByRole('tab');
    await expect(tabs).toHaveText([
      /Summary/,
      'Transcription',
      'Recording',
      'Integrations',
      'Privacy and usage',
    ]);
    // Configured provider: no Required badge.
    await expect(window.locator('#configAiRequiredBadge')).toBeHidden();

    const summaryTab = tabs.nth(0);
    await summaryTab.focus();
    await window.keyboard.press('ArrowRight');
    await expect(tabs.nth(1)).toBeFocused();
    await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true');
    await expect(window.locator('#config-pane-transcription')).toBeVisible();
    await expect(window.locator('#config-pane-summary')).toBeHidden();
    await expect(summaryTab).toHaveAttribute('tabindex', '-1');
    await window.keyboard.press('ArrowRight');
    await expect(tabs.nth(2)).toBeFocused();
    await expect(window.locator('#config-pane-recording')).toBeVisible();
    await expect(window.locator('#config-pane-transcription')).toBeHidden();
    await window.keyboard.press('End');
    await expect(tabs.nth(4)).toBeFocused();
    await expect(window.locator('#config-pane-advanced')).toBeVisible();
    await window.keyboard.press('ArrowRight');
    await expect(summaryTab).toBeFocused();
    await window.keyboard.press('ArrowLeft');
    await expect(tabs.nth(4)).toBeFocused();
    await window.keyboard.press('Home');
    await expect(summaryTab).toBeFocused();
    await expect(window.locator('#config-pane-summary')).toBeVisible();
    // Only the selected tab is in the Tab order.
    await expect(dialog(window).locator('[role="tab"][tabindex="0"]')).toHaveCount(1);
    // Every group of settings is a fieldset with a legend.
    await expect(dialog(window).locator('fieldset:not(:has(> legend))')).toHaveCount(0);
    await expect(window.locator('#config-pane-recording legend')).toHaveText([
      'Shortcut',
      'Length',
    ]);

    await tabs.nth(2).click();
    const shortcut = window.locator('#globalShortcut');
    await shortcut.focus();
    await window.keyboard.press('a');
    await expect(window.locator('#globalShortcutError')).toContainText('Add a modifier key');
    await expect(shortcut).toHaveAttribute('aria-invalid', 'true');
    await window.keyboard.press('Tab');
    await expect(window.locator('#resetGlobalShortcut')).toBeFocused();
    await window.keyboard.press('Shift+Tab');
    await expect(shortcut).toBeFocused();
    await window.locator('#resetGlobalShortcut').click();
    await expect(shortcut).toHaveValue('CommandOrControl+Shift+L');
    await expect(window.locator('#globalShortcutError')).toBeHidden();
    await shortcut.focus();
    await window.keyboard.press('Escape');
    await expect(dialog(window)).toBeHidden();
  });
});

test('cancel discards edits, Save persists them, and an untouched Save is a no-op', async () => {
  await withSettings(
    {
      aiProvider: 'gemini',
      geminiApiKey: 'gemini-e2e',
      knownWords: ['Listener'],
      maxRecordingMinutes: 90,
    },
    async ({ window, configPath, readConfig }) => {
      // Startup may normalize config.json; compare against what it settled on.
      await openSettings(window);
      await window.locator('#cancelConfig').click();
      const settled = readFileSync(configPath, 'utf8');

      await openSettings(window);
      await window.getByRole('tab', { name: 'Recording' }).click();
      await window.locator('#maxRecordingMinutes').fill('15');
      await window.locator('#cancelConfig').click();
      expect(readFileSync(configPath, 'utf8')).toBe(settled);
      await openSettings(window);
      await window.getByRole('tab', { name: 'Recording' }).click();
      await expect(window.locator('#maxRecordingMinutes')).toHaveValue('90');
      await window.locator('#saveConfig').click();
      await expect(dialog(window)).toBeHidden();
      expect(readConfig()).toEqual(JSON.parse(settled));

      // Edits survive switching tabs before Save.
      await openSettings(window);
      await window.getByRole('tab', { name: 'Recording' }).click();
      await window.locator('#maxRecordingMinutes').fill('30');
      await window.getByRole('tab', { name: 'Transcription', exact: true }).click();
      await window.locator('#knownWordsField').fill('Orca');
      await window.locator('#knownWordsField').press('Enter');
      await window.getByRole('tab', { name: 'Integrations' }).click();
      await window.locator('#notionDatabaseId').fill('db-e2e');
      await window.getByRole('tab', { name: 'Recording' }).click();
      await expect(window.locator('#maxRecordingMinutes')).toHaveValue('30');
      await window.locator('#saveConfig').click();
      await expect(dialog(window)).toBeHidden();
      const saved = readConfig();
      expect(saved.maxRecordingMinutes).toBe(30);
      expect(saved.knownWords).toEqual(['Listener', 'Orca']);
      expect(saved.notionDatabaseId).toBe('db-e2e');
      expect(saved.geminiApiKey).toBe('gemini-e2e');

      // Reopen shows the saved values; Save without edits leaves the file alone.
      const afterSave = readFileSync(configPath, 'utf8');
      await openSettings(window);
      await expect(window.locator('#notionDatabaseId')).toHaveValue('db-e2e');
      await expect(dialog(window).locator('#knownWordsChips .chip-text')).toHaveText([
        'Listener',
        'Orca',
      ]);
      await window.locator('#saveConfig').click();
      await expect(dialog(window)).toBeHidden();
      expect(readConfig()).toEqual(JSON.parse(afterSave));
    },
  );
});

test('shortcut Reset stores the default sentinel instead of pinning the default', async () => {
  const custom = 'CommandOrControl+Alt+Shift+F12';
  await withSettings(
    { aiProvider: 'gemini', geminiApiKey: 'gemini-e2e', globalShortcut: custom },
    async ({ window, readConfig }) => {
      const shortcut = window.locator('#globalShortcut');
      await openSettings(window);
      await window.getByRole('tab', { name: 'Recording' }).click();
      await expect(shortcut).toHaveValue(custom);
      await window.locator('#resetGlobalShortcut').click();
      await expect(shortcut).toHaveValue('CommandOrControl+Shift+L');
      await window.locator('#saveConfig').click();
      await expect(dialog(window)).toBeHidden();
      // '' is the stored "use the default" value, as for the model resets.
      expect(readConfig().globalShortcut).toBe('');

      // Reopen resolves the sentinel to the default, and an untouched Save
      // keeps the sentinel rather than writing the default out.
      await openSettings(window);
      await window.getByRole('tab', { name: 'Recording' }).click();
      await expect(shortcut).toHaveValue('CommandOrControl+Shift+L');
      await window.locator('#saveConfig').click();
      await expect(dialog(window)).toBeHidden();
      expect(readConfig().globalShortcut).toBe('');
    },
  );
});

test('missing credentials point to the field instead of an alert', async () => {
  await withSettings({ aiProvider: 'gemini' }, async ({ window, configPath }) => {
    await openSettings(window);
    await expect(window.locator('#configAiRequiredBadge')).toBeVisible();
    const before = readFileSync(configPath, 'utf8');

    // Each field requireAiSetup can open Settings on lives beside its feature:
    // Gemini summaries keep the Gemini key in Summary, and Auto live captions
    // put the OpenAI key in Live captions. Unused ones stay in their markup slot.
    const panes = await window.evaluate(() =>
      ['geminiApiKey', 'chatgptLogin', 'openaiApiKey', 'sonioxApiKey', 'transcriptionProvider'].map(
        (id) => document.getElementById(id)?.closest<HTMLElement>('.config-pane')?.dataset.pane,
      ),
    );
    expect(panes).toEqual([
      'summary',
      'summary',
      'transcription',
      'transcription',
      'transcription',
    ]);
    await expect(window.locator('#config-pane-summary #geminiApiKey')).toBeVisible();

    // A notice links to the credential it needs, which appears beside the choice.
    await window.getByRole('tab', { name: 'Transcription', exact: true }).click();
    await expect(window.locator('#sonioxApiKey')).toBeHidden();
    await window.locator('#transcriptionProvider').selectOption('soniox');
    await expect(window.locator('#sonioxApiKey')).toBeVisible();
    const link = window.locator('#transcriptionProviderNotice').getByRole('button', {
      name: 'Add a Soniox API key',
    });
    await link.click();
    await expect(window.locator('#config-tab-transcription')).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(window.locator('#sonioxApiKey')).toBeFocused();

    // Save without a Gemini key: stay open, focus the key, explain inline.
    await window.getByRole('tab', { name: 'Privacy and usage' }).click();
    await window.locator('#saveConfig').click();
    await expect(dialog(window)).toBeVisible();
    await expect(window.locator('#geminiApiKey')).toBeFocused();
    await expect(window.locator('#geminiApiKey')).toHaveAttribute('aria-invalid', 'true');
    await expect(window.locator('#geminiApiKeyError')).toContainText('Enter a Gemini API key');
    expect(readFileSync(configPath, 'utf8')).toBe(before);

    await window.locator('#geminiApiKey').fill('gemini-e2e');
    await expect(window.locator('#geminiApiKeyError')).toBeHidden();
    await expect(window.locator('#configAiRequiredBadge')).toBeHidden();
  });
});

// Visual review aid, off by default: LISTENER_E2E_SHOTS=/tmp/dir pnpm test:e2e
const shotsDir = process.env.LISTENER_E2E_SHOTS;
test('captures every Settings tab for visual review', async () => {
  test.skip(!shotsDir, 'LISTENER_E2E_SHOTS is not set');
  const screenshotApp = new ReusableApp('settings-shots', { fresh: true });
  try {
    await withSettings(
      {
        aiProvider: 'chatgpt',
        transcriptionProvider: 'gemini',
        liveSttProvider: 'soniox',
        knownWords: ['Listener', 'Orca'],
      },
      async ({ window }) => {
        await window.emulateMedia({ reducedMotion: 'reduce' });
        await window.setViewportSize({ width: 1100, height: 900 });
        await openSettings(window);
        for (const tab of ['summary', 'transcription', 'recording', 'integrations', 'advanced']) {
          await window.locator(`#config-tab-${tab}`).click();
          await window
            .locator('.config-modal')
            .screenshot({ path: join(shotsDir!, `settings-${tab}.png`) });
        }
        await window.setViewportSize({ width: 420, height: 760 });
        await window.locator('#config-tab-summary').click();
        await window.screenshot({ path: join(shotsDir!, 'settings-narrow.png') });

        // Where each credential lands for the main provider combinations,
        // with the modal unclipped so a whole tab fits in one image.
        await window.setViewportSize({ width: 1100, height: 2600 });
        await window.addStyleTag({
          content: '.config-modal { max-height: none !important; }',
        });
        const combos = [
          ['gemini', 'gemini', 'gemini'],
          ['chatgpt', 'gemini', 'auto'],
          ['chatgpt', 'openai', 'openai'],
          ['gemini', 'soniox', 'auto'],
          ['chatgpt', 'auto', 'auto'],
        ] as const;
        for (const [ai, file, live] of combos) {
          await window.locator('#config-tab-summary').click();
          await window.locator('#aiProvider').selectOption(ai);
          await window.locator('#config-tab-transcription').click();
          await window.locator('#transcriptionProvider').selectOption(file);
          await window.locator('#liveSttProvider').selectOption(live);
          for (const tab of ['summary', 'transcription']) {
            await window.locator(`#config-tab-${tab}`).click();
            await window.locator('.config-modal').screenshot({
              path: join(shotsDir!, `combo-${ai}-${file}-${live}-${tab}.png`),
            });
          }
        }
      },
      screenshotApp,
    );
  } finally {
    await screenshotApp.close();
  }
});
