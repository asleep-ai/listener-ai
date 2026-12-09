// "Clean up" dialog: lists recordings that are too short or whose transcript
// came back empty (found by main), with what was said in each. Recordings not
// transcribed yet can be transcribed one after another from here, so they can
// be read before deciding. Each row has its own Delete button that removes
// that recording right away; nothing is deleted in bulk.

import type { CleanupCandidate } from '../../src/sessionCleanup';
import { requireAiSetup } from './config-modal';
import { showToast } from './notifications';
import { loadRecordings } from './recordings-list';
import { transcribeWithFfmpegRetry } from './transcription-modal';

function formatDuration(seconds: number, estimated: boolean): string {
  const whole = Math.round(seconds);
  const text = whole < 60 ? `${whole}s` : `${Math.floor(whole / 60)}m ${whole % 60}s`;
  return estimated ? `about ${text}` : text;
}

function describeCandidate(candidate: CleanupCandidate): string {
  const parts = [
    new Date(candidate.createdAt).toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    }),
  ];
  if (candidate.durationSeconds !== undefined) {
    parts.push(formatDuration(candidate.durationSeconds, candidate.durationEstimated === true));
  }
  if (candidate.durationEstimated && !candidate.reasons.includes('empty-transcript')) {
    parts.push('Length estimated from file size');
  }
  if (candidate.reasons.includes('empty-transcript')) parts.push('Empty transcript');
  if (candidate.hasNotes) parts.push('Has flagged notes');
  return parts.join(' · ');
}

let transcriptBlockSeq = 0;

// What was said, so a recording can be judged before it is deleted: a
// three-line preview that expands in place, or why there is nothing to show.
function transcriptBlock(candidate: CleanupCandidate): HTMLElement {
  const block = document.createElement('div');
  block.className = 'cleanup-transcript';
  const text = document.createElement('p');
  text.className = 'cleanup-transcript-text';
  if (candidate.transcribing || !candidate.transcript) {
    text.classList.add('is-missing');
    text.textContent = candidate.transcribing
      ? 'Transcribing…'
      : candidate.transcribed
        ? 'Transcript came back empty.'
        : 'Not transcribed yet.';
    block.appendChild(text);
    return block;
  }
  text.id = `cleanup-transcript-${++transcriptBlockSeq}`;
  text.textContent = candidate.transcriptTruncated
    ? `${candidate.transcript}…`
    : candidate.transcript;
  block.appendChild(text);
  // Long enough to be clamped: offer the rest in place.
  if (candidate.transcript.length > 160 || candidate.transcript.split('\n').length > 3) {
    text.classList.add('is-clamped');
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'config-link-button cleanup-transcript-toggle';
    toggle.textContent = 'Show more';
    toggle.setAttribute('aria-expanded', 'false');
    toggle.setAttribute('aria-controls', text.id);
    toggle.addEventListener('click', () => {
      const expanded = text.classList.toggle('is-clamped') === false;
      toggle.textContent = expanded ? 'Show less' : 'Show more';
      toggle.setAttribute('aria-expanded', String(expanded));
    });
    block.appendChild(toggle);
  }
  return block;
}

export function setupSessionCleanup(): void {
  const button = document.getElementById('cleanupRecordingsButton');
  button?.addEventListener('click', () => {
    void openCleanupDialog();
  });
}

async function openCleanupDialog(): Promise<void> {
  const modal = document.getElementById('cleanupModal') as HTMLDialogElement | null;
  const list = document.getElementById('cleanupList');
  const status = document.getElementById('cleanupStatus');
  const threshold = document.getElementById('cleanupThreshold') as HTMLSelectElement | null;
  const doneBtn = document.getElementById('cleanupDone');
  const closeBtn = document.getElementById('cleanupClose');
  const transcribeAllBtn = document.getElementById(
    'cleanupTranscribeAll',
  ) as HTMLButtonElement | null;
  if (!modal || !list || !status || !threshold || !doneBtn || !closeBtn || !transcribeAllBtn) {
    return;
  }
  if (modal.open) return;

  let loadToken = 0;
  let candidates: CleanupCandidate[] = [];
  let batchRunning = false;
  // Threshold the shown list was built with; main re-checks against it.
  let shownThreshold = Number(threshold.value);

  const setStatus = (text: string, isError = false): void => {
    status.textContent = text;
    status.classList.toggle('error', isError);
  };

  const showEmpty = (text: string): void => {
    list.innerHTML = '';
    const li = document.createElement('li');
    li.className = 'merge-list-empty';
    li.textContent = text;
    list.appendChild(li);
  };

  const deleteButtons = (): HTMLButtonElement[] =>
    Array.from(list.querySelectorAll<HTMLButtonElement>('.cleanup-delete'));

  const deleteRow = async (
    candidate: CleanupCandidate,
    li: HTMLElement,
    button: HTMLButtonElement,
  ): Promise<void> => {
    if (button.disabled) return;
    button.disabled = true;
    button.textContent = 'Deleting…';
    try {
      const result = await window.electronAPI.deleteCleanupCandidates(
        [candidate.path],
        shownThreshold,
      );
      const error = !result.success
        ? result.error
        : result.failed.length > 0
          ? result.failed[0].error
          : undefined;
      if (error) {
        button.disabled = false;
        button.textContent = 'Delete';
        if (modal.open) setStatus(`Couldn't delete "${candidate.title}": ${error}`, true);
        else showToast(`Couldn't delete "${candidate.title}": ${error}`, 'error');
        return;
      }
      void loadRecordings();
      if (!modal.open || !li.isConnected) return;
      // Keep keyboard focus in the list: the next row's Delete, else the
      // previous one, else the length picker.
      const buttons = deleteButtons();
      const index = buttons.indexOf(button);
      const next = buttons[index + 1] ?? buttons[index - 1];
      li.remove();
      setStatus(`Deleted "${candidate.title}".`);
      if (deleteButtons().length === 0) showEmpty('Nothing left to clean up.');
      (next ?? threshold).focus();
    } catch (err) {
      button.disabled = false;
      button.textContent = 'Delete';
      setStatus(err instanceof Error ? err.message : String(err), true);
    }
  };

  const untranscribed = (): CleanupCandidate[] =>
    candidates.filter((c) => !c.transcribed && !c.transcribing);

  const updateTranscribeAll = (): void => {
    const pending = untranscribed().length;
    transcribeAllBtn.hidden = pending === 0 && !batchRunning;
    transcribeAllBtn.disabled = batchRunning;
    transcribeAllBtn.textContent = batchRunning
      ? 'Transcribing…'
      : `Transcribe ${pending} not yet transcribed`;
  };

  const render = (): void => {
    // A refresh while the user is in the list keeps focus on the same row.
    const focusedPath = list.contains(document.activeElement)
      ? (document.activeElement?.closest<HTMLElement>('li')?.dataset.path ?? null)
      : null;
    list.innerHTML = '';
    updateTranscribeAll();
    if (candidates.length === 0) {
      showEmpty('Nothing to clean up.');
      if (focusedPath !== null) threshold.focus();
      return;
    }
    for (const candidate of candidates) {
      const li = document.createElement('li');
      li.dataset.path = candidate.path;
      const info = document.createElement('div');
      info.className = 'merge-list-item-info';
      const title = document.createElement('div');
      title.className = 'merge-list-item-title';
      title.textContent = candidate.title;
      const meta = document.createElement('div');
      meta.className = 'merge-list-item-meta';
      meta.textContent = describeCandidate(candidate);
      info.append(title, meta, transcriptBlock(candidate));
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'cleanup-delete';
      button.textContent = 'Delete';
      button.setAttribute('aria-label', `Delete ${candidate.title}, ${meta.textContent}`);
      // Main refuses to delete a recording that is being transcribed.
      button.disabled = candidate.transcribing === true;
      button.addEventListener('click', () => {
        void deleteRow(candidate, li, button);
      });
      li.append(info, button);
      list.appendChild(li);
    }
    if (focusedPath !== null) {
      const row = Array.from(list.querySelectorAll<HTMLElement>('li')).find(
        (li) => li.dataset.path === focusedPath,
      );
      const target = row?.querySelector<HTMLButtonElement>('.cleanup-delete:not(:disabled)');
      (target ?? threshold).focus();
    }
  };

  // `quiet` refreshes in place during a transcription batch: no placeholder,
  // and the batch keeps the status line.
  const load = async ({ quiet = false } = {}): Promise<void> => {
    const token = ++loadToken;
    const requested = Number(threshold.value);
    if (!quiet) {
      showEmpty('Looking for short or empty recordings…');
      setStatus('');
    }
    try {
      const result = await window.electronAPI.findCleanupCandidates(requested);
      if (token !== loadToken || !modal.open) return;
      if (!result.success) {
        showEmpty('Could not check recordings.');
        setStatus(result.error, true);
        return;
      }
      shownThreshold = requested;
      candidates = result.candidates;
      render();
      if (quiet) return;
      const count = candidates.length;
      setStatus(
        count === 0 ? 'No recordings match.' : `${count} recording${count === 1 ? '' : 's'} found.`,
      );
    } catch (err) {
      if (token !== loadToken || !modal.open) return;
      showEmpty('Could not check recordings.');
      setStatus(err instanceof Error ? err.message : String(err), true);
    }
  };

  const onThresholdChange = (): void => {
    void load({ quiet: batchRunning });
  };

  // Transcribes the listed recordings that have no transcript yet, one at a
  // time, refreshing the list after each so its transcript can be read right
  // away. Closing the dialog stops new ones from starting; a transcription
  // already running finishes in main.
  const onTranscribeAll = async (): Promise<void> => {
    if (batchRunning || untranscribed().length === 0) return;
    if (!(await requireAiSetup({ transcription: true }))) return;
    if (!modal.open) return;
    const queue = untranscribed().map((c) => c.path);
    batchRunning = true;
    updateTranscribeAll();
    let done = 0;
    const failures: string[] = [];
    for (const [index, filePath] of queue.entries()) {
      if (!modal.open) break;
      // Skip a row deleted or transcribed elsewhere since the batch started.
      if (!untranscribed().some((c) => c.path === filePath)) continue;
      setStatus(`Transcribing ${index + 1} of ${queue.length}…`);
      const run = transcribeWithFfmpegRetry(filePath, () => modal.open);
      // Main admits the job before this scan runs, so the row shows it.
      void load({ quiet: true });
      try {
        const result = await run;
        if (result.success) done++;
        else if (!result.cancelled) failures.push(result.error || 'Unknown error');
      } catch (err) {
        failures.push(err instanceof Error ? err.message : String(err));
      }
      if (modal.open) await load({ quiet: true });
    }
    batchRunning = false;
    const summary =
      `Transcribed ${done} of ${queue.length}.` +
      (failures.length > 0 ? ` ${failures.length} failed: ${failures[0]}` : '');
    if (modal.open) {
      updateTranscribeAll();
      setStatus(summary, failures.length > 0);
    } else {
      showToast(summary, failures.length > 0 ? 'error' : undefined);
    }
  };
  const onTranscribeAllClick = (): void => {
    void onTranscribeAll();
  };

  const cleanup = (): void => {
    loadToken++;
    threshold.removeEventListener('change', onThresholdChange);
    transcribeAllBtn.removeEventListener('click', onTranscribeAllClick);
    doneBtn.removeEventListener('click', close);
    closeBtn.removeEventListener('click', close);
    modal.removeEventListener('cancel', onEscape);
  };
  function close(): void {
    cleanup();
    if (modal!.open) modal!.close();
  }
  // <dialog> emits `cancel` on ESC; route it through the same cleanup so
  // listeners don't leak across reopens.
  function onEscape(e: Event): void {
    e.preventDefault();
    close();
  }

  threshold.addEventListener('change', onThresholdChange);
  transcribeAllBtn.addEventListener('click', onTranscribeAllClick);
  doneBtn.addEventListener('click', close);
  closeBtn.addEventListener('click', close);
  modal.addEventListener('cancel', onEscape);
  modal.showModal();
  await load();
}
