// "Clean up" dialog: lists recordings that are too short or whose transcript
// came back empty (found by main), lets the user review the selection, and
// deletes the selected ones in one batch.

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
  const selectAll = document.getElementById('cleanupSelectAll') as HTMLInputElement | null;
  const confirmBtn = document.getElementById('cleanupConfirm') as HTMLButtonElement | null;
  const cancelBtn = document.getElementById('cleanupCancel');
  const closeBtn = document.getElementById('cleanupClose');
  if (
    !modal ||
    !list ||
    !status ||
    !threshold ||
    !selectAll ||
    !confirmBtn ||
    !cancelBtn ||
    !closeBtn
  ) {
    return;
  }
  if (modal.open) return;

  let candidates: CleanupCandidate[] = [];
  let loadToken = 0;
  let deleting = false;
  // Threshold the shown list was built with; main re-checks against it.
  let shownThreshold = Number(threshold.value);

  const checkboxes = (): HTMLInputElement[] =>
    Array.from(list.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'));
  const selectedPaths = (): string[] =>
    checkboxes()
      .filter((box) => box.checked)
      .map((box) => box.value);

  const setStatus = (text: string, isError = false): void => {
    status.textContent = text;
    status.classList.toggle('error', isError);
  };

  const updateSelectionState = (): void => {
    const boxes = checkboxes();
    const count = boxes.filter((box) => box.checked).length;
    selectAll.disabled = boxes.length === 0 || deleting;
    selectAll.checked = boxes.length > 0 && count === boxes.length;
    selectAll.indeterminate = count > 0 && count < boxes.length;
    threshold.disabled = deleting;
    for (const box of boxes) box.disabled = deleting;
    // Stays enabled while deleting so keyboard focus is not dropped;
    // onConfirm ignores repeat presses.
    confirmBtn.disabled = count === 0 && !deleting;
    confirmBtn.setAttribute('aria-disabled', String(deleting));
    confirmBtn.textContent = count > 0 ? `Delete ${count}` : 'Delete';
  };

  const showEmpty = (text: string): void => {
    list.innerHTML = '';
    const li = document.createElement('li');
    li.className = 'merge-list-empty';
    li.textContent = text;
    list.appendChild(li);
  };

  const render = (): void => {
    list.innerHTML = '';
    if (candidates.length === 0) {
      showEmpty('Nothing to clean up.');
      updateSelectionState();
      return;
    }
    for (const candidate of candidates) {
      const li = document.createElement('li');
      const label = document.createElement('label');
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.value = candidate.path;
      box.checked = candidate.preselected;
      box.addEventListener('change', updateSelectionState);
      const info = document.createElement('div');
      info.className = 'merge-list-item-info';
      const title = document.createElement('div');
      title.className = 'merge-list-item-title';
      title.textContent = candidate.title;
      const meta = document.createElement('div');
      meta.className = 'merge-list-item-meta';
      meta.textContent = describeCandidate(candidate);
      info.append(title, meta);
      label.append(box, info);
      li.appendChild(label);
      list.appendChild(li);
    }
    updateSelectionState();
  };

  const load = async (): Promise<void> => {
    const token = ++loadToken;
    const requested = Number(threshold.value);
    showEmpty('Looking for short or empty recordings…');
    updateSelectionState();
    setStatus('');
    try {
      const result = await window.electronAPI.findCleanupCandidates(requested);
      if (token !== loadToken || !modal.open) return;
      if (!result.success) {
        candidates = [];
        showEmpty('Could not check recordings.');
        setStatus(result.error, true);
        updateSelectionState();
        return;
      }
      candidates = result.candidates;
      shownThreshold = requested;
      render();
      setStatus(
        candidates.length === 0
          ? 'No recordings match.'
          : `${candidates.length} recording${candidates.length === 1 ? '' : 's'} found.`,
      );
    } catch (err) {
      if (token !== loadToken || !modal.open) return;
      showEmpty('Could not check recordings.');
      setStatus(err instanceof Error ? err.message : String(err), true);
    }
  };

  const onSelectAll = (): void => {
    for (const box of checkboxes()) box.checked = selectAll.checked;
    updateSelectionState();
  };

  const onThresholdChange = (): void => {
    void load();
  };

  const onConfirm = async (): Promise<void> => {
    const paths = selectedPaths();
    if (deleting || paths.length === 0) return;
    deleting = true;
    updateSelectionState();
    setStatus(`Deleting ${paths.length}…`);
    try {
      const result = await window.electronAPI.deleteCleanupCandidates(paths, shownThreshold);
      deleting = false;
      if (!result.success) {
        setStatus(result.error, true);
        updateSelectionState();
        return;
      }
      void loadRecordings();
      const deleted = result.deleted.length;
      if (result.failed.length === 0) {
        close();
        showToast(`Deleted ${deleted} recording${deleted === 1 ? '' : 's'}.`);
        return;
      }
      await load();
      setStatus(
        `Deleted ${deleted}. ${result.failed.length} could not be deleted: ${result.failed[0].error}`,
        true,
      );
    } catch (err) {
      deleting = false;
      setStatus(err instanceof Error ? err.message : String(err), true);
      updateSelectionState();
    }
  };

  const cleanup = (): void => {
    loadToken++;
    threshold.removeEventListener('change', onThresholdChange);
    selectAll.removeEventListener('change', onSelectAll);
    confirmBtn.removeEventListener('click', onConfirm);
    cancelBtn.removeEventListener('click', close);
    closeBtn.removeEventListener('click', close);
    modal.removeEventListener('cancel', onEscape);
  };
  function close(): void {
    // The dialog stays until a running delete reports back, so its outcome
    // is always shown.
    if (deleting) return;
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
  selectAll.addEventListener('change', onSelectAll);
  confirmBtn.addEventListener('click', onConfirm);
  cancelBtn.addEventListener('click', close);
  closeBtn.addEventListener('click', close);
  modal.addEventListener('cancel', onEscape);
  modal.showModal();
  await load();
}
