// "Clean up" dialog: lists notes in which the AI found nothing worth keeping,
// notes whose transcript came back empty, and recordings not transcribed yet
// (found by main), with what was said in each. "Check with AI" asks the small
// judge model about notes it has not judged yet, a few at a time; recordings
// not transcribed yet can be transcribed one after another and are judged as
// each finishes. Each row has its own Delete button that removes that note
// (or recording) right away; nothing is deleted in bulk.

import type {
  CleanupItem,
  CleanupNote,
  CleanupRecording,
  UnjudgedNote,
} from '../../src/sessionCleanup';
import { requireAiSetup } from './config-modal';
import { showToast } from './notifications';
import { loadRecordings } from './recordings-list';
import { showSavedTranscript, transcribeWithFfmpegRetry } from './transcription-modal';

/** Judge calls in flight at once. */
const CHECK_CONCURRENCY = 3;
/** Consecutive failures that stop a check run (offline, bad key, quota). */
const CHECK_FAILURE_LIMIT = 3;

function rowKey(item: CleanupItem): string {
  return item.kind === 'note' ? `note:${item.id}` : `recording:${item.path}`;
}

// The file's own length reads as "12m 4s"; a size-based estimate as "about …".
function formatDuration(item: { durationSeconds?: number; durationEstimated?: boolean }): string {
  const whole = Math.round(item.durationSeconds ?? 0);
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  const text = h > 0 ? `${h}h ${m}m ${s}s` : m > 0 ? `${m}m ${s}s` : `${s}s`;
  return item.durationEstimated ? `about ${text}` : text;
}

function describeItem(item: CleanupItem): string {
  const parts: string[] = [];
  if (item.createdAt) {
    parts.push(
      new Date(item.createdAt).toLocaleString(undefined, {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      }),
    );
  }
  if (item.kind === 'recording') {
    if (item.durationSeconds !== undefined) parts.push(formatDuration(item));
    parts.push(item.empty ? 'No speech found' : 'Not transcribed');
    if (!item.deletable && !item.transcribing) parts.push('Transcribe it to check before deleting');
    return parts.join(' · ');
  }
  if (item.durationSeconds !== undefined) parts.push(formatDuration(item));
  if (item.empty) parts.push('Empty transcript');
  else parts.push(`${item.transcriptChars.toLocaleString()} characters`);
  if (item.speakers > 0) parts.push(`${item.speakers} speaker${item.speakers === 1 ? '' : 's'}`);
  if (item.hasNotes) parts.push('Has flagged notes');
  if (!item.audioLocal) parts.push('Audio not on this device');
  if (item.busy) parts.push('In use');
  return parts.join(' · ');
}

let expandableSeq = 0;

// A labelled block of text that shows a few lines and expands in place.
function expandableText(
  className: string,
  label: string,
  body: string,
  truncated = false,
): HTMLElement {
  const block = document.createElement('div');
  block.className = `cleanup-transcript ${className}`;
  const heading = document.createElement('div');
  heading.className = 'cleanup-label';
  heading.textContent = label;
  const text = document.createElement('p');
  text.className = 'cleanup-transcript-text';
  text.id = `cleanup-text-${++expandableSeq}`;
  text.textContent = truncated ? `${body}…` : body;
  block.append(heading, text);
  // Long enough to be clamped: offer the rest in place.
  if (body.length > 240 || body.split('\n').length > 4) {
    text.classList.add('is-clamped');
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'config-link-button cleanup-transcript-toggle';
    toggle.textContent = 'Show more';
    toggle.setAttribute('aria-expanded', 'false');
    toggle.setAttribute('aria-controls', text.id);
    toggle.setAttribute('aria-label', `Show more of the ${label.toLowerCase()}`);
    toggle.addEventListener('click', () => {
      const expanded = text.classList.toggle('is-clamped') === false;
      toggle.textContent = expanded ? 'Show less' : 'Show more';
      toggle.setAttribute('aria-expanded', String(expanded));
      toggle.setAttribute(
        'aria-label',
        `Show ${expanded ? 'less' : 'more'} of the ${label.toLowerCase()}`,
      );
    });
    block.appendChild(toggle);
  }
  return block;
}

// What was said, so a note can be judged before it is deleted: a preview
// that expands in place, or why there is nothing to show.
function transcriptBlock(item: CleanupItem): HTMLElement {
  const transcript = item.kind === 'note' ? item.transcript : undefined;
  if (transcript) {
    return expandableText(
      'cleanup-transcript-block',
      'Transcript',
      transcript,
      (item as CleanupNote).transcriptTruncated,
    );
  }
  const block = document.createElement('div');
  block.className = 'cleanup-transcript';
  const text = document.createElement('p');
  text.className = 'cleanup-transcript-text is-missing';
  text.textContent =
    item.kind === 'recording' && item.transcribing
      ? 'Transcribing…'
      : item.empty
        ? item.kind === 'recording'
          ? 'No speech was found when it was transcribed.'
          : 'Transcript came back empty.'
        : 'Not transcribed yet.';
  block.appendChild(text);
  return block;
}

// Opens the whole saved note over the dialog; closing it returns here.
async function openNote(item: CleanupNote): Promise<void> {
  try {
    const result = await window.electronAPI.getSavedNote(item.folderPath);
    if (!result.success || !result.data) throw new Error('unavailable');
    showSavedTranscript('', item.title, result.data, item.id);
  } catch {
    showToast('Unable to open this note', 'error');
  }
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
  const doneBtn = document.getElementById('cleanupDone');
  const closeBtn = document.getElementById('cleanupClose');
  const checkAllBtn = document.getElementById('cleanupCheckAll') as HTMLButtonElement | null;
  const transcribeAllBtn = document.getElementById(
    'cleanupTranscribeAll',
  ) as HTMLButtonElement | null;
  if (!modal || !list || !status || !doneBtn || !closeBtn || !checkAllBtn || !transcribeAllBtn) {
    return;
  }
  if (modal.open) return;

  let loadToken = 0;
  let items: CleanupItem[] = [];
  let unjudged: UnjudgedNote[] = [];
  let checking = false;
  let transcribing = false;
  // This opening of the dialog ended. The <dialog> element is shared, so a
  // batch from an earlier opening checks this, not `modal.open`.
  let closed = false;
  // Rows deleted in this opening; a scan that started before the delete
  // finished must not bring them back.
  const deletedKeys = new Set<string>();

  const setStatus = (text: string, isError = false): void => {
    status.textContent = text;
    status.classList.toggle('error', isError);
  };
  const report = (text: string, isError = false): void => {
    if (!closed) setStatus(text, isError);
    else showToast(text, isError ? 'error' : undefined);
  };

  const showEmpty = (text: string): void => {
    list.innerHTML = '';
    const li = document.createElement('li');
    li.className = 'merge-list-empty';
    li.textContent = text;
    list.appendChild(li);
  };

  // Where keyboard focus goes when the list has nothing left to focus.
  const fallbackFocus = (): HTMLElement =>
    [checkAllBtn, transcribeAllBtn].find((b) => !b.hidden && !b.disabled) ?? doneBtn;

  const deleteButtons = (): HTMLButtonElement[] =>
    Array.from(list.querySelectorAll<HTMLButtonElement>('.cleanup-delete'));

  const deleteRow = async (
    item: CleanupItem,
    li: HTMLElement,
    button: HTMLButtonElement,
  ): Promise<void> => {
    if (button.disabled) return;
    button.disabled = true;
    button.textContent = 'Deleting…';
    try {
      const result = await window.electronAPI.deleteCleanupItem(
        item.kind === 'note'
          ? { kind: 'note', id: item.id, generationId: item.generationId }
          : { kind: 'recording', path: item.path },
      );
      if (!result.success) {
        button.disabled = false;
        button.textContent = 'Delete';
        report(`Couldn't delete "${item.title}": ${result.error}`, true);
        return;
      }
      deletedKeys.add(rowKey(item));
      items = items.filter((other) => rowKey(other) !== rowKey(item));
      void loadRecordings();
      if (closed || !li.isConnected) return;
      // Keep keyboard focus in the list: the next row's Delete, else the
      // previous one, else the first action button.
      const buttons = deleteButtons();
      const index = buttons.indexOf(button);
      const enabled = (b: HTMLButtonElement | undefined) => (b && !b.disabled ? b : undefined);
      const next =
        buttons.slice(index + 1).find((b) => enabled(b)) ??
        buttons
          .slice(0, index)
          .reverse()
          .find((b) => enabled(b));
      li.remove();
      setStatus(`Deleted "${item.title}".`);
      if (deleteButtons().length === 0) showEmpty('Nothing left to clean up.');
      (next ?? fallbackFocus()).focus();
    } catch (err) {
      button.disabled = false;
      button.textContent = 'Delete';
      setStatus(err instanceof Error ? err.message : String(err), true);
    }
  };

  const untranscribed = (): CleanupRecording[] =>
    items.filter(
      (item): item is CleanupRecording =>
        item.kind === 'recording' && !item.transcribing && !item.empty,
    );

  const updateActions = (): void => {
    const pendingChecks = unjudged.length;
    checkAllBtn.hidden = pendingChecks === 0 && !checking;
    checkAllBtn.disabled = checking || transcribing;
    checkAllBtn.textContent = checking
      ? 'Checking…'
      : `Check ${pendingChecks} note${pendingChecks === 1 ? '' : 's'} with AI`;
    const pendingTranscriptions = untranscribed().length;
    transcribeAllBtn.hidden = pendingTranscriptions === 0 && !transcribing;
    transcribeAllBtn.disabled = transcribing || checking;
    transcribeAllBtn.textContent = transcribing
      ? 'Transcribing…'
      : `Transcribe ${pendingTranscriptions} not yet transcribed`;
  };

  const render = (): void => {
    // A refresh while the user is in the list keeps focus on the same row.
    const focusedKey = list.contains(document.activeElement)
      ? (document.activeElement?.closest<HTMLElement>('li')?.dataset.key ?? null)
      : null;
    list.innerHTML = '';
    updateActions();
    if (items.length === 0) {
      showEmpty(
        unjudged.length > 0
          ? 'Nothing found yet. Check notes with AI to look further.'
          : 'Nothing to clean up.',
      );
      if (focusedKey !== null) fallbackFocus().focus();
      return;
    }
    for (const item of items) {
      const li = document.createElement('li');
      li.dataset.key = rowKey(item);
      const info = document.createElement('div');
      info.className = 'merge-list-item-info';
      const title = document.createElement('div');
      title.className = 'merge-list-item-title';
      title.textContent = item.title;
      const meta = document.createElement('div');
      meta.className = 'merge-list-item-meta';
      meta.textContent = describeItem(item);
      info.append(title, meta);
      if (item.kind === 'note' && item.reason) {
        const reason = document.createElement('p');
        reason.className = 'cleanup-reason';
        reason.textContent = `AI: ${item.reason}`;
        info.appendChild(reason);
      }
      if (item.kind === 'note' && item.summary) {
        info.appendChild(expandableText('cleanup-summary', 'Summary', item.summary));
      }
      info.appendChild(transcriptBlock(item));
      if (item.kind === 'note') {
        const open = document.createElement('button');
        open.type = 'button';
        open.className = 'config-link-button cleanup-open';
        open.textContent = 'Open note';
        open.setAttribute('aria-label', `Open the whole note ${item.title}`);
        open.addEventListener('click', () => {
          void openNote(item);
        });
        info.appendChild(open);
      }
      li.appendChild(info);
      // A long recording never transcribed may be a whole meeting: it gets no
      // Delete until it has been transcribed and checked.
      if (item.kind === 'note' || item.deletable || item.transcribing) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'cleanup-delete';
        button.textContent = 'Delete';
        button.setAttribute('aria-label', `Delete ${item.title}, ${meta.textContent}`);
        // Main refuses to delete a row that is in use or being transcribed.
        button.disabled = item.kind === 'note' ? item.busy === true : item.transcribing === true;
        button.addEventListener('click', () => {
          void deleteRow(item, li, button);
        });
        li.appendChild(button);
      }
      list.appendChild(li);
    }
    if (focusedKey !== null) {
      const row = Array.from(list.querySelectorAll<HTMLElement>('li')).find(
        (li) => li.dataset.key === focusedKey,
      );
      const target = row?.querySelector<HTMLButtonElement>('.cleanup-delete:not(:disabled)');
      (target ?? fallbackFocus()).focus();
    }
  };

  // `quiet` refreshes in place during a batch: no placeholder, and the batch
  // keeps the status line.
  const load = async ({ quiet = false } = {}): Promise<void> => {
    const token = ++loadToken;
    if (!quiet) {
      showEmpty('Looking for recordings to clean up…');
      setStatus('');
    }
    try {
      const result = await window.electronAPI.scanCleanup();
      if (token !== loadToken || closed) return;
      if (!result.success) {
        showEmpty('Could not check recordings.');
        setStatus(result.error, true);
        return;
      }
      items = result.items.filter((item) => !deletedKeys.has(rowKey(item)));
      unjudged = result.unjudged;
      render();
      if (quiet) return;
      const count = items.length;
      const pending = unjudged.length;
      setStatus(
        (count === 0 ? 'Nothing found.' : `${count} found.`) +
          (pending > 0
            ? ` ${pending} note${pending === 1 ? ' has' : 's have'} not been checked with AI yet.`
            : ''),
      );
    } catch (err) {
      if (token !== loadToken || closed) return;
      showEmpty('Could not check recordings.');
      setStatus(err instanceof Error ? err.message : String(err), true);
    }
  };

  // Applies one judge result: a note with nothing worth keeping joins the
  // list, one worth keeping stays out of it.
  const applyJudged = (id: string, item: CleanupNote | undefined): void => {
    unjudged = unjudged.filter((n) => n.id !== id);
    items = items.filter((other) => !(other.kind === 'note' && other.id === id));
    if (item) {
      items.push(item);
      items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    }
    if (!closed) render();
  };

  // Asks the judge about each note, CHECK_CONCURRENCY at a time. Closing the
  // dialog stops new checks from starting; ones in flight still finish and
  // are cached in main.
  // `stopped` is a failure every remaining note would hit too (bad key,
  // plan, quota, offline): the run ends at once with that one message.
  const runChecks = async (
    ids: string[],
  ): Promise<{ found: number; checked: number; failures: string[]; stopped?: string }> => {
    const queue = [...ids];
    let found = 0;
    let checked = 0;
    let consecutiveFailures = 0;
    let stopped: string | undefined;
    const failures: string[] = [];
    const worker = async (): Promise<void> => {
      for (;;) {
        if (closed || stopped || consecutiveFailures >= CHECK_FAILURE_LIMIT) return;
        const id = queue.shift();
        if (id === undefined) return;
        try {
          const result = await window.electronAPI.judgeCleanupNote(id);
          if (result.success) {
            consecutiveFailures = 0;
            checked++;
            if (result.item) found++;
            applyJudged(id, result.item);
          } else if (result.stop) {
            stopped ??= result.error;
          } else {
            consecutiveFailures++;
            failures.push(result.error);
          }
        } catch (err) {
          consecutiveFailures++;
          failures.push(err instanceof Error ? err.message : String(err));
        }
        if (!closed && !stopped) {
          setStatus(`Checked ${checked} of ${ids.length}… ${found} with nothing worth keeping.`);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(CHECK_CONCURRENCY, ids.length) }, worker));
    return { found, checked, failures, ...(stopped !== undefined ? { stopped } : {}) };
  };

  const describeChecks = (
    total: number,
    run: { found: number; checked: number; failures: string[]; stopped?: string },
  ): string => {
    if (run.stopped) {
      return run.checked > 0
        ? `Stopped after ${run.checked} of ${total}: ${run.stopped}`
        : `Could not check notes: ${run.stopped}`;
    }
    return (
      `Checked ${run.checked} of ${total}: ${run.found} with nothing worth keeping.` +
      (run.failures.length > 0
        ? ` ${run.failures.length} could not be checked: ${run.failures[0]}`
        : '')
    );
  };

  const onCheckAll = async (): Promise<void> => {
    if (checking || transcribing || unjudged.length === 0) return;
    if (!(await requireAiSetup({ transcription: false }))) return;
    if (closed) return;
    checking = true;
    updateActions();
    const ids = unjudged.map((n) => n.id);
    const run = await runChecks(ids);
    checking = false;
    if (!closed) updateActions();
    report(describeChecks(ids.length, run), run.stopped !== undefined || run.failures.length > 0);
  };

  // Transcribes the listed recordings that have no transcript yet, one at a
  // time, and has the AI check each new note as it is saved, so the list
  // shows right away whether it is worth keeping. Closing the dialog stops
  // new ones from starting; a transcription already running finishes in main.
  const onTranscribeAll = async (): Promise<void> => {
    if (transcribing || checking || untranscribed().length === 0) return;
    if (!(await requireAiSetup({ transcription: true }))) return;
    if (closed) return;
    const queue = untranscribed().map((r) => r.path);
    transcribing = true;
    updateActions();
    let done = 0;
    let found = 0;
    let noSpeech = 0;
    const failures: string[] = [];
    for (const [index, filePath] of queue.entries()) {
      if (closed) break;
      // Skip a row deleted or transcribed elsewhere since the batch started.
      if (!untranscribed().some((r) => r.path === filePath)) continue;
      setStatus(`Transcribing ${index + 1} of ${queue.length}…`);
      const run = transcribeWithFfmpegRetry(filePath, () => !closed);
      // Main admits the job before this scan runs, so the row shows it.
      void load({ quiet: true });
      try {
        const result = await run;
        if (result.success) {
          done++;
          if (!closed) await load({ quiet: true });
          if (result.folderName && !closed) {
            setStatus(`Checking transcript ${index + 1} of ${queue.length} with AI…`);
            const checked = await runChecks([result.folderName]);
            found += checked.found;
            failures.push(...checked.failures, ...(checked.stopped ? [checked.stopped] : []));
          }
        } else if (result.errorDetails?.errorType === 'no-speech') {
          // Main kept it as an empty transcript; the row now offers Delete.
          noSpeech++;
        } else if (!result.cancelled) {
          failures.push(result.error || 'Unknown error');
        }
      } catch (err) {
        failures.push(err instanceof Error ? err.message : String(err));
      }
      if (!closed) await load({ quiet: true });
    }
    transcribing = false;
    if (!closed) updateActions();
    report(
      `Transcribed ${done} of ${queue.length}` +
        (done > 0 ? `; ${found} with nothing worth keeping.` : '.') +
        (noSpeech > 0 ? ` ${noSpeech} had no speech.` : '') +
        (failures.length > 0 ? ` ${failures.length} failed: ${failures[0]}` : ''),
      failures.length > 0,
    );
  };

  const onCheckAllClick = (): void => {
    void onCheckAll();
  };
  const onTranscribeAllClick = (): void => {
    void onTranscribeAll();
  };

  const cleanup = (): void => {
    closed = true;
    loadToken++;
    checkAllBtn.removeEventListener('click', onCheckAllClick);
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

  checkAllBtn.addEventListener('click', onCheckAllClick);
  transcribeAllBtn.addEventListener('click', onTranscribeAllClick);
  doneBtn.addEventListener('click', close);
  closeBtn.addEventListener('click', close);
  modal.addEventListener('cancel', onEscape);
  modal.showModal();
  await load();
}
