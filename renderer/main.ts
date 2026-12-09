// Renderer entry. Replaces the legacy `<script src="renderer.js">` tag.
// Wires every feature module's `setup*()` after DOMContentLoaded so each
// module owns its own DOM and IPC bindings.

import { setupRecorder } from './audio/recorder';
import { setupFileHandler } from './services/file-handler';
import { setupRendererLogger } from './services/renderer-logger';
import { getDom, initDom } from './state';
import { setupBackgroundOperations } from './ui/background-operations';
import { setupAgentConfirmHandler, setupHomeChat, setupModalChat } from './ui/chat-panel';
import { setupConfigModal, showConfigModal } from './ui/config-modal';
import { setupDragAndDrop, setupPasteListener } from './ui/drag-drop';
import { setupDriveStatusLine } from './ui/drive-status';
import { setupHomeToggles } from './ui/home-toggles';
import { setupLiveNotes } from './ui/live-notes';
import { setupLiveSession } from './ui/live-session';
import { setupMicSelector } from './ui/mic-selector';
import { setupNotifications } from './ui/notifications';
import { setupPermissionStatus } from './ui/permission-status';
import { loadRecordings, setupRecordingsList } from './ui/recordings-list';
import { setupSessionCleanup } from './ui/session-cleanup';
import { setupReleaseNotes } from './ui/release-notes';
import { setupSearch } from './ui/search';
import { setupTranscriptionJobs } from './ui/transcription-jobs';
import { progressBelongsToModal, setupTranscriptionModal } from './ui/transcription-modal';
import { setupUpdateBadge } from './ui/update-badge';
import { initRendererSentry } from './sentry';

// Initialize error tracking first so the earliest failures are captured. DSN,
// release, opt-out gating, and PII scrubbing all live in the main process
// (src/sentry.ts); this only hooks the renderer and forwards events there.
// Sentry's own global handlers capture window.onerror / unhandledrejection, so
// the app's existing handlers below can stay focused on the user-facing alert.
initRendererSentry();

// Global error handler -- shows a user-visible alert in production builds.
window.addEventListener('error', (event) => {
  console.error('Renderer error:', event.error);
  if (!window.location.href.includes('localhost')) {
    const msg = event.error?.message ?? 'Unknown error';
    alert(`Application error: ${msg}\n\nPlease restart the application.`);
  }
});

// Verify the preload bridge succeeded before any module tries to use it.
if (!window.electronAPI) {
  console.error('electronAPI not found! Preload script may have failed.');
  document.body.innerHTML =
    '<div style="padding: 20px; color: red;">Error: Application failed to load properly. Please restart.</div>';
  throw new Error('electronAPI not available');
}

setupRendererLogger();

// File handler is a service singleton consumed by drag-drop, paste, and
// dialog flows. Set up at module load (no DOM dependency) so callers can
// rely on `window.fileHandler` from the first DOMContentLoaded handler.
setupFileHandler();

window.addEventListener('DOMContentLoaded', async () => {
  try {
    const recordButton = document.getElementById('recordButton') as HTMLButtonElement | null;
    const statusIndicator = document.getElementById('statusIndicator');
    const statusText = document.getElementById('statusText');
    const recordingTime = document.getElementById('recordingTime');
    const meetingTitle = document.getElementById('meetingTitle') as HTMLInputElement | null;
    const recordingsListEl = document.getElementById('recordingsList');
    const autoModeToggle = document.getElementById('autoModeToggle') as HTMLInputElement | null;

    if (
      !recordButton ||
      !statusIndicator ||
      !statusText ||
      !recordingTime ||
      !meetingTitle ||
      !recordingsListEl ||
      !autoModeToggle
    ) {
      throw new Error('Required DOM elements missing');
    }

    initDom({
      recordButton,
      statusIndicator,
      statusText,
      recordingTime,
      meetingTitle,
      recordingsList: recordingsListEl,
      autoModeToggle,
      progressContainer: document.getElementById('transcriptionProgress'),
      progressFill: document.getElementById('progressFill'),
      progressText: document.getElementById('progressText'),
      dragDropZone: document.getElementById('dragDropZone'),
    });

    // Setup order: notifications first (other modules call showNotification),
    // recorder before UI that triggers it, then UI modules in any order.
    setupNotifications();
    // Job state first: rows, auto mode and the modal reconnect from it.
    const jobsReady = setupTranscriptionJobs();
    void setupBackgroundOperations();
    setupRecorder();
    setupLiveNotes();
    setupLiveSession();
    setupHomeToggles();
    setupMicSelector();
    setupPermissionStatus();
    setupRecordingsList();
    setupSessionCleanup();
    setupDriveStatusLine();
    setupSearch();
    setupConfigModal();
    setupTranscriptionModal();
    setupHomeChat();
    setupModalChat();
    setupAgentConfirmHandler();
    setupReleaseNotes();
    setupUpdateBadge();
    setupDragAndDrop();
    setupPasteListener();

    // Modal progress bar. Drag-drop transcribe (handleTranscribe) and merge
    // both drive their progress through this listener. Gate on the modal's
    // progress container being VISIBLE -- inline row transcribes never show
    // the modal, so updates land while hidden and waste DOM mutations; worse,
    // they'd leak the inline message into the modal next time it opens. Also
    // gate on the job the modal belongs to, so a row transcription running at
    // the same time never moves the modal's bar.
    // recordings-list.ts owns the inline rows via main-owned job state.
    window.electronAPI.onTranscriptionProgress((progress) => {
      const dom = getDom();
      if (!dom.progressContainer || !dom.progressFill || !dom.progressText) return;
      if (dom.progressContainer.style.display === 'none') return;
      if (!progressBelongsToModal(progress)) return;
      dom.progressFill.style.width = `${progress.percent}%`;
      dom.progressText.textContent = progress.message;
    });

    window.electronAPI.onOpenConfig(() => {
      void showConfigModal();
    });
    window.electronAPI.signalUiReady();

    // Open recordings folder button (header).
    const openFolderButton = document.getElementById('openFolderButton');
    if (openFolderButton) {
      openFolderButton.addEventListener('click', async () => {
        await window.electronAPI.openRecordingsFolder();
      });
    }

    // Initial async work: load recordings list. Missing AI setup is surfaced
    // only when an action that needs it is chosen (requireAiSetup), never on
    // startup.
    await jobsReady;
    await loadRecordings();

    const loadingIndicator = document.getElementById('loadingIndicator');
    if (loadingIndicator) loadingIndicator.style.display = 'none';
  } catch (error) {
    console.error('Failed to initialize app:', error);
    const msg = error instanceof Error ? error.message : String(error);
    document.body.innerHTML = `<div style="padding: 20px; color: red;">
      <h2>Failed to start application</h2>
      <p>${msg}</p>
      <p>Please restart the application.</p>
    </div>`;
  }
});
