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

test('credential sections follow every provider that uses them', async () => {
  await withSettings(
    {
      aiProvider: 'chatgpt',
      transcriptionProvider: 'gemini',
      liveSttProvider: 'chunked',
      geminiApiKey: 'gemini-e2e',
    },
    async ({ window }) => {
      await openSettings(window);
      const gemini = dialog(window).locator('fieldset[data-provider="gemini"]');
      const chatgpt = dialog(window).locator('fieldset[data-provider="chatgpt"]');
      // Summaries on the ChatGPT plan, transcription on Gemini: both sections
      // are needed, and 12s chunked captions also go through the
      // transcription service.
      await expect(gemini).toBeVisible();
      await expect(chatgpt).toBeVisible();
      await expect(window.locator('#chatgptUsage')).toHaveText(
        'Used for summaries and Ask Listener.',
      );
      await expect(window.locator('#geminiUsage')).toHaveText(
        'Used for transcribing recordings and live captions.',
      );
      await expect(window.locator('#geminiApiKey')).toHaveValue('gemini-e2e');

      // Model fields sit beside the choice that runs them, never on AI connection.
      const aiPane = window.locator('#config-pane-ai');
      const transcriptionPane = window.locator('#config-pane-transcription');
      const summaryPane = window.locator('#config-pane-summary');
      for (const id of ['geminiFlashModelSelect', 'openaiTranscriptionModelSelect']) {
        await expect(transcriptionPane.locator(`#${id}`)).toHaveCount(1);
        await expect(aiPane.locator(`#${id}`)).toHaveCount(0);
      }
      for (const id of ['geminiModelSelect', 'geminiThinkingLevel', 'chatgptModelSelect']) {
        await expect(summaryPane.locator(`#${id}`)).toHaveCount(1);
        await expect(aiPane.locator(`#${id}`)).toHaveCount(0);
      }
      await expect(summaryPane.locator('#summaryPrompt')).toHaveCount(1);
      // Only the running provider's model shows: ChatGPT summaries, Gemini files.
      await window.getByRole('tab', { name: 'Summary', exact: true }).click();
      await expect(window.locator('#chatgptModelSelect')).toBeVisible();
      await expect(window.locator('#geminiModelSelect')).toBeHidden();
      await expect(window.locator('#geminiThinkingLevel')).toBeHidden();
      await window.getByRole('tab', { name: 'Transcription', exact: true }).click();
      await expect(window.locator('#geminiFlashModelSelect')).toBeVisible();
      await expect(window.locator('#openaiTranscriptionModelSelect')).toBeHidden();

      await window.locator('#transcriptionProvider').selectOption('auto');
      // Auto under ChatGPT transcribes nothing, so Gemini is no longer used.
      await expect(window.locator('#transcriptionProviderNotice')).toContainText(
        'ChatGPT sign-in cannot transcribe audio',
      );
      await expect(window.locator('#geminiFlashModelSelect')).toBeHidden();
      await expect(window.locator('#openaiTranscriptionModelSelect')).toBeHidden();
      await window.getByRole('tab', { name: /AI connection/ }).click();
      await expect(gemini).toBeHidden();

      // Gemini Live brings the Gemini key back under ChatGPT summaries.
      await window.getByRole('tab', { name: 'Transcription', exact: true }).click();
      await window.locator('#liveSttProvider').selectOption('gemini');
      await window.getByRole('tab', { name: /AI connection/ }).click();
      await expect(gemini).toBeVisible();
      await expect(window.locator('#geminiUsage')).toHaveText('Used for live captions.');

      // Gemini summaries with OpenAI API transcription: ChatGPT sign-in never
      // carries audio, so its section goes away and the OpenAI key is named.
      await window.locator('#aiProvider').selectOption('gemini');
      await window.getByRole('tab', { name: 'Transcription', exact: true }).click();
      await window.locator('#transcriptionProvider').selectOption('openai');
      await expect(window.locator('#openaiTranscriptionModelSelect')).toBeVisible();
      // The Gemini Flash model still translates live captions for Gemini summaries.
      await expect(window.locator('#geminiFlashModelSelect')).toBeVisible();
      await window.getByRole('tab', { name: 'Summary', exact: true }).click();
      await expect(window.locator('#geminiModelSelect')).toBeVisible();
      await expect(window.locator('#geminiThinkingLevel')).toBeVisible();
      await expect(window.locator('#chatgptModelSelect')).toBeHidden();
      await window.getByRole('tab', { name: /AI connection/ }).click();
      await expect(chatgpt).toBeHidden();
      await expect(window.locator('#openaiUsage')).toHaveText('Used for transcribing recordings.');
      await expect(window.locator('#geminiUsage')).toHaveText(
        'Used for summaries and Ask Listener and live captions.',
      );
      // The OpenAI and Soniox keys are never hidden.
      await expect(window.locator('#openaiApiKey')).toBeVisible();
      await expect(window.locator('#sonioxApiKey')).toBeVisible();
    },
  );
});

test('tabs follow the ARIA keyboard model and the shortcut field does not trap focus', async () => {
  await withSettings({ aiProvider: 'gemini', geminiApiKey: 'gemini-e2e' }, async ({ window }) => {
    await openSettings(window);
    const tabs = dialog(window).getByRole('tab');
    await expect(tabs).toHaveText([
      /AI connection/,
      'Transcription',
      'Summary',
      'Recording',
      'Integrations',
      'Privacy and usage',
    ]);
    // Configured provider: no Required badge.
    await expect(window.locator('#configAiRequiredBadge')).toBeHidden();

    const aiTab = tabs.nth(0);
    await aiTab.focus();
    await window.keyboard.press('ArrowRight');
    await expect(tabs.nth(1)).toBeFocused();
    await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true');
    await expect(window.locator('#config-pane-transcription')).toBeVisible();
    await expect(window.locator('#config-pane-ai')).toBeHidden();
    await expect(aiTab).toHaveAttribute('tabindex', '-1');
    await window.keyboard.press('ArrowRight');
    await expect(tabs.nth(2)).toBeFocused();
    await expect(window.locator('#config-pane-summary')).toBeVisible();
    await expect(window.locator('#config-pane-transcription')).toBeHidden();
    await window.keyboard.press('End');
    await expect(tabs.nth(5)).toBeFocused();
    await expect(window.locator('#config-pane-advanced')).toBeVisible();
    await window.keyboard.press('ArrowRight');
    await expect(aiTab).toBeFocused();
    await window.keyboard.press('ArrowLeft');
    await expect(tabs.nth(5)).toBeFocused();
    await window.keyboard.press('Home');
    await expect(aiTab).toBeFocused();
    await expect(window.locator('#config-pane-ai')).toBeVisible();
    // Only the selected tab is in the Tab order.
    await expect(dialog(window).locator('[role="tab"][tabindex="0"]')).toHaveCount(1);
    // Every group of settings is a fieldset with a legend.
    await expect(dialog(window).locator('fieldset:not(:has(> legend))')).toHaveCount(0);
    await expect(window.locator('#config-pane-recording legend')).toHaveText([
      'Shortcut',
      'Length',
    ]);

    await tabs.nth(3).click();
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

    // The summary provider's help links to the tabs that hold its choices.
    const providerHelp = window.locator('#aiProviderHelp');
    await providerHelp.getByRole('button', { name: 'Summary', exact: true }).click();
    await expect(window.locator('#config-tab-summary')).toHaveAttribute('aria-selected', 'true');
    await expect(window.locator('#summaryPrompt')).toBeFocused();
    await window
      .locator('#config-pane-summary')
      .getByRole('button', { name: 'AI connection' })
      .click();
    await expect(window.locator('#aiProvider')).toBeFocused();
    await providerHelp.getByRole('button', { name: 'Transcription', exact: true }).click();
    await expect(window.locator('#config-tab-transcription')).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(window.locator('#transcriptionProvider')).toBeFocused();

    // Each field requireAiSetup can open Settings on lives on the expected tab.
    const panes = await window.evaluate(() =>
      ['geminiApiKey', 'chatgptLogin', 'openaiApiKey', 'sonioxApiKey', 'transcriptionProvider'].map(
        (id) => document.getElementById(id)?.closest<HTMLElement>('.config-pane')?.dataset.pane,
      ),
    );
    expect(panes).toEqual(['ai', 'ai', 'ai', 'ai', 'transcription']);

    // A notice on the Transcription tab links to the credential it needs.
    await window.locator('#transcriptionProvider').selectOption('soniox');
    const link = window.locator('#transcriptionProviderNotice').getByRole('button', {
      name: 'Add a Soniox API key',
    });
    await link.click();
    await expect(window.getByRole('tab', { name: /AI connection/ })).toHaveAttribute(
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
        for (const tab of [
          'ai',
          'transcription',
          'summary',
          'recording',
          'integrations',
          'advanced',
        ]) {
          await window.locator(`#config-tab-${tab}`).click();
          await window
            .locator('.config-modal')
            .screenshot({ path: join(shotsDir!, `settings-${tab}.png`) });
        }
        await window.setViewportSize({ width: 420, height: 760 });
        await window.locator('#config-tab-ai').click();
        await window.screenshot({ path: join(shotsDir!, 'settings-narrow.png') });
      },
      screenshotApp,
    );
  } finally {
    await screenshotApp.close();
  }
});
