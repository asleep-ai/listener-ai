// "Clean up" dialog: lists recordings that are too short or whose transcript
// came back empty (found by main). Each row has its own Delete button that
// removes that recording right away; nothing is deleted in bulk.

import type { CleanupCandidate } from '../../src/sessionCleanup';
import { showToast } from './notifications';
import { loadRecordings } from './recordings-list';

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
  if (!candidate.transcript) {
    text.classList.add('is-missing');
    text.textContent = candidate.transcribed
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
  if (!modal || !list || !status || !threshold || !doneBtn || !closeBtn) return;
  if (modal.open) return;

  let loadToken = 0;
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

  const render = (candidates: CleanupCandidate[]): void => {
    list.innerHTML = '';
    if (candidates.length === 0) {
      showEmpty('Nothing to clean up.');
      return;
    }
    for (const candidate of candidates) {
      const li = document.createElement('li');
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
      button.addEventListener('click', () => {
        void deleteRow(candidate, li, button);
      });
      li.append(info, button);
      list.appendChild(li);
    }
  };

  const load = async (): Promise<void> => {
    const token = ++loadToken;
    const requested = Number(threshold.value);
    showEmpty('Looking for short or empty recordings…');
    setStatus('');
    try {
      const result = await window.electronAPI.findCleanupCandidates(requested);
      if (token !== loadToken || !modal.open) return;
      if (!result.success) {
        showEmpty('Could not check recordings.');
        setStatus(result.error, true);
        return;
      }
      shownThreshold = requested;
      render(result.candidates);
      const count = result.candidates.length;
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
    void load();
  };

  const cleanup = (): void => {
    loadToken++;
    threshold.removeEventListener('change', onThresholdChange);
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
  doneBtn.addEventListener('click', close);
  closeBtn.addEventListener('click', close);
  modal.addEventListener('cancel', onEscape);
  modal.showModal();
  await load();
}
