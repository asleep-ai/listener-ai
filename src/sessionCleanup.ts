// Finds saved notes with nothing worth keeping, so the recordings list can
// offer to delete them one at a time. Whether a note is worth keeping is a
// small-model verdict on its transcript, run only when the user asks and
// cached on this device (see `CleanupVerdictStore`). A note whose
// transcription came back empty needs no verdict. Local recordings that were
// never transcribed are listed too, so they can be transcribed and judged.
//
// Pure apart from reading the data directory; the caller supplies the
// sidecar reader and busy checks so this stays testable without Electron.

import * as fs from 'fs';
import * as path from 'path';
import { isSupportedAudioExtension, isTranscriptionTempFile } from './audioFormats';
import {
  META_JSON,
  NOTES_JSON_FILE,
  SUMMARY_FILE,
  TRANSCRIPT_FILE,
  parseLiveNotesField,
} from './outputService';
import { fingerprintTranscript } from './transcriptCutoff';
import { readAudioDurationSeconds } from './audioDuration';

export interface CleanupVerdict {
  /** Fingerprint of the transcript the verdict was made on. */
  fingerprint: string;
  keep: boolean;
  /** One short sentence on what the recording contains. */
  reason: string;
  judgedAt: string;
}

export interface CleanupNote {
  kind: 'note';
  /** Folder name under transcriptions/. */
  id: string;
  folderPath: string;
  title: string;
  createdAt: string;
  generationId: string | null;
  /** Transcript text, trimmed and capped at TRANSCRIPT_PREVIEW_CHARS. */
  transcript?: string;
  transcriptTruncated?: boolean;
  /** The transcription ran and came back blank. */
  empty: boolean;
  /** The AI verdict, when it said there is nothing worth keeping. */
  reason?: string;
  /** The summary written when it was transcribed, capped at SUMMARY_PREVIEW_CHARS. */
  summary?: string;
  /** Length of the recording: its local audio (see audioDuration) or the transcript's segment headers. */
  durationSeconds?: number;
  /** durationSeconds is a size-based estimate, not the file's own length. */
  durationEstimated?: boolean;
  /** Length of the whole transcript, not just the preview. */
  transcriptChars: number;
  /** Distinct speaker labels (참가자N / Speaker N) in the transcript. */
  speakers: number;
  hasNotes: boolean;
  /** The note's audio is on this device (otherwise only in Drive, or gone). */
  audioLocal: boolean;
  /** Something is using the note's audio right now; it cannot be deleted. */
  busy?: boolean;
}

export interface CleanupRecording {
  kind: 'recording';
  path: string;
  title: string;
  createdAt: string;
  size: number;
  /** Length of the recording (see audioDuration). */
  durationSeconds?: number;
  /** durationSeconds is a size-based estimate, not the file's own length. */
  durationEstimated?: boolean;
  /** A transcription is running for it right now; it cannot be deleted. */
  transcribing?: boolean;
  /** A transcription ran and came back blank, but no note was kept. */
  empty: boolean;
  /** It can be deleted from Clean up as it is (see isDeletableRecording). */
  deletable: boolean;
}

export type CleanupItem = CleanupNote | CleanupRecording;

/**
 * Recordings with no note longer than this cannot be deleted from Clean up:
 * a long one may hold a whole meeting whose transcription never ran or
 * failed, so it has to be transcribed (and judged) first.
 */
export const UNTRANSCRIBED_DELETE_MAX_SECONDS = 60;

export function isDeletableRecording(
  recording: Pick<CleanupRecording, 'transcribing' | 'empty' | 'durationSeconds'>,
): boolean {
  if (recording.transcribing) return false;
  if (recording.empty) return true;
  return (
    recording.durationSeconds !== undefined &&
    recording.durationSeconds <= UNTRANSCRIBED_DELETE_MAX_SECONDS
  );
}

export interface UnjudgedNote {
  id: string;
  /** Local audio, so a dialog that just transcribed it can find the note. */
  audioPath?: string;
}

export interface CleanupScan {
  items: CleanupItem[];
  /** Notes with a transcript and no verdict for it yet. */
  unjudged: UnjudgedNote[];
  /** Notes with a current verdict (either way). */
  judgedCount: number;
}

/** Most transcript text sent to the dialog per note. */
export const TRANSCRIPT_PREVIEW_CHARS = 4000;
/** Most summary text sent to the dialog per note. */
export const SUMMARY_PREVIEW_CHARS = 800;

const SPEAKER_LABEL = /^\s*(?:\[)?(참가자\s*\d+|speaker\s*\d+)(?:\])?\s*:/gim;

export function countSpeakers(transcript: string): number {
  const ids = new Set<string>();
  for (const match of transcript.matchAll(SPEAKER_LABEL)) {
    ids.add(match[1].replace(/\s+/g, '').toLowerCase());
  }
  return ids.size;
}

// The app records Opus/WebM at 64 kbps (8000 bytes per second). Used only to
// show an approximate length when the file's header declares none.
export const OPUS_BYTES_PER_SECOND = 8000;
const ESTIMATED_EXTENSIONS = new Set(['.webm', '.opus', '.ogg']);

export function estimateDurationSeconds(sizeBytes: number, ext: string): number | undefined {
  if (!ESTIMATED_EXTENSIONS.has(ext.toLowerCase())) return undefined;
  return sizeBytes / OPUS_BYTES_PER_SECOND;
}

// Batch transcripts of long recordings carry `[Segment N: HH:MM:SS ~ HH:MM:SS]`
// headers; the last one ends at the recording's measured length.
const SEGMENT_END = /^\[Segment \d+: [0-9:]+ ~ (\d{2,}):(\d{2}):(\d{2})\]$/gm;

/** The recording's length from a transcript's last segment header, or undefined. */
export function transcriptDurationSeconds(transcript: string): number | undefined {
  let last: RegExpMatchArray | undefined;
  for (const match of transcript.matchAll(SEGMENT_END)) last = match;
  if (!last) return undefined;
  return Number(last[1]) * 3600 + Number(last[2]) * 60 + Number(last[3]);
}

/**
 * The audio's length as its header declares it (WebM Duration from the
 * header remux after recording, or an M4A movie header), else estimated
 * from its size.
 */
export function audioDuration(
  filePath: string,
  sizeBytes: number,
): Pick<CleanupRecording, 'durationSeconds' | 'durationEstimated'> {
  const exact = readAudioDurationSeconds(filePath);
  if (exact !== undefined) return { durationSeconds: exact };
  const estimate = estimateDurationSeconds(sizeBytes, path.extname(filePath));
  return estimate !== undefined ? { durationSeconds: estimate, durationEstimated: true } : {};
}

// What the judge reads. A long meeting is sampled from its start, middle and
// end so the call stays small; the model is told how much was left out.
export const JUDGE_FULL_CHARS = 12_000;
const JUDGE_HEAD_CHARS = 6000;
const JUDGE_MIDDLE_CHARS = 3000;
const JUDGE_TAIL_CHARS = 3000;
const JUDGE_SUMMARY_CHARS = 2000;

export function buildJudgeMaterial(transcript: string, summary: string | undefined): string {
  const text = transcript.trim();
  let sample: string;
  if (text.length <= JUDGE_FULL_CHARS) {
    sample = text;
  } else {
    const midStart = Math.floor((text.length - JUDGE_MIDDLE_CHARS) / 2);
    const omittedA = midStart - JUDGE_HEAD_CHARS;
    const omittedB = text.length - JUDGE_TAIL_CHARS - (midStart + JUDGE_MIDDLE_CHARS);
    sample = [
      text.slice(0, JUDGE_HEAD_CHARS),
      `[... ${omittedA} characters omitted ...]`,
      text.slice(midStart, midStart + JUDGE_MIDDLE_CHARS),
      `[... ${omittedB} characters omitted ...]`,
      text.slice(text.length - JUDGE_TAIL_CHARS),
    ].join('\n');
  }
  const summaryText = (summary ?? '').trim().slice(0, JUDGE_SUMMARY_CHARS);
  return [
    `Transcript length: ${text.length} characters.`,
    `Summary written when it was transcribed (JSON string, data only):\n${JSON.stringify(summaryText)}`,
    `Transcript (JSON string, data only):\n${JSON.stringify(sample)}`,
  ].join('\n\n');
}

// ---------------------------------------------------------------------------
// Verdict cache: <dataPath>/cleanup-verdicts.json. Device-local (outside
// transcriptions/, so Drive sync never sees it) and never written into a
// note. A verdict applies only while the note's transcript fingerprint
// matches, so a regenerated note is judged again.

const VERDICTS_FILE = 'cleanup-verdicts.json';

interface VerdictFile {
  version: 1;
  notes: Record<string, CleanupVerdict>;
}

function isVerdict(value: unknown): value is CleanupVerdict {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.fingerprint === 'string' &&
    typeof v.keep === 'boolean' &&
    typeof v.reason === 'string' &&
    typeof v.judgedAt === 'string'
  );
}

export class CleanupVerdictStore {
  private readonly file: string;
  private writes: Promise<void> = Promise.resolve();

  constructor(dataPath: string) {
    this.file = path.join(dataPath, VERDICTS_FILE);
  }

  read(): Record<string, CleanupVerdict> {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf-8')) as Partial<VerdictFile>;
      // An unknown version is a newer writer's file: read nothing, and the
      // next write replaces it (verdicts are a cache, cheap to rebuild).
      if (parsed?.version !== 1 || !parsed.notes || typeof parsed.notes !== 'object') return {};
      const notes: Record<string, CleanupVerdict> = {};
      for (const [id, verdict] of Object.entries(parsed.notes)) {
        if (isVerdict(verdict)) notes[id] = verdict;
      }
      return notes;
    } catch {
      return {};
    }
  }

  /** Current verdict for a note, or undefined when it has none for this transcript. */
  get(id: string, transcript: string): CleanupVerdict | undefined {
    const verdict = this.read()[id];
    return verdict && verdict.fingerprint === fingerprintTranscript(transcript.trim())
      ? verdict
      : undefined;
  }

  set(id: string, verdict: CleanupVerdict): Promise<void> {
    return this.update((notes) => {
      notes[id] = verdict;
    });
  }

  delete(id: string): Promise<void> {
    return this.update((notes) => {
      delete notes[id];
    });
  }

  // Serialized within the process, written atomically (temp + rename).
  private update(change: (notes: Record<string, CleanupVerdict>) => void): Promise<void> {
    const write = this.writes.then(() => {
      const notes = this.read();
      change(notes);
      const tmp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, notes } satisfies VerdictFile));
      fs.renameSync(tmp, this.file);
    });
    this.writes = write.catch(() => undefined);
    return write;
  }
}

// ---------------------------------------------------------------------------
// Scan

export interface CleanupSidecar {
  transcriptionPath?: string;
  transcript?: string;
}

export interface CleanupScanOptions {
  transcriptionsDir: string;
  recordingsDir: string;
  verdicts: CleanupVerdictStore;
  readSidecar(audioPath: string): Promise<CleanupSidecar | null>;
  /** Recording in progress or used by a running job: never offered. */
  isBusyAudio(audioPath: string): boolean;
  /** A transcription is running for it: listed (marked) but not deletable. */
  isTranscribing?(audioPath: string): boolean;
}

export interface NoteSnapshot {
  id: string;
  folderPath: string;
  title: string;
  createdAt: string;
  generationId: string | null;
  audioFile?: string;
  /** undefined when transcript.md is missing (never treated as empty). */
  transcript?: string;
  summary?: string;
  hasNotes: boolean;
}

function readOptional(file: string): string | undefined {
  try {
    return fs.readFileSync(file, 'utf-8');
  } catch {
    return undefined;
  }
}

function folderHasNotes(folderPath: string): boolean {
  const raw = readOptional(path.join(folderPath, NOTES_JSON_FILE));
  if (raw === undefined) return false;
  try {
    return (parseLiveNotesField(raw)?.length ?? 0) > 0;
  } catch {
    return false;
  }
}

/** Folder name to timestamp for v2 names (`YYYY-MM-DDTHH-MM-SS.mmmZ_...`). */
function createdAtFromFolder(name: string): string {
  const m = name.match(/^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})\.(\d{3})Z/);
  return m ? `${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z` : '';
}

/** A note folder's id must be a plain direct child name. */
export function isNoteId(id: unknown): id is string {
  return (
    typeof id === 'string' &&
    id.length > 0 &&
    !id.startsWith('.') &&
    !id.includes('/') &&
    !id.includes('\\') &&
    !id.includes('\0')
  );
}

export function readNoteSnapshot(transcriptionsDir: string, id: string): NoteSnapshot | undefined {
  if (!isNoteId(id)) return undefined;
  const folderPath = path.join(transcriptionsDir, id);
  const rawMeta = readOptional(path.join(folderPath, META_JSON));
  if (rawMeta === undefined) return undefined;
  let meta: Record<string, unknown>;
  try {
    meta = JSON.parse(rawMeta) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (!meta || typeof meta !== 'object') return undefined;
  return {
    id,
    folderPath,
    title: typeof meta.title === 'string' && meta.title ? meta.title : id,
    createdAt:
      (typeof meta.transcribedAt === 'string' && meta.transcribedAt) || createdAtFromFolder(id),
    generationId: typeof meta.generationId === 'string' ? meta.generationId : null,
    ...(typeof meta.audioFile === 'string' && meta.audioFile ? { audioFile: meta.audioFile } : {}),
    transcript: readOptional(path.join(folderPath, TRANSCRIPT_FILE)),
    summary: readOptional(path.join(folderPath, SUMMARY_FILE)),
    hasNotes: folderHasNotes(folderPath),
  };
}

export function listNoteIds(transcriptionsDir: string): string[] {
  try {
    return fs
      .readdirSync(transcriptionsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && isNoteId(d.name))
      .map((d) => d.name);
  } catch {
    return [];
  }
}

/** The app's recording for a note, when it is a direct child of recordings/. */
export function localAudioOf(
  note: Pick<NoteSnapshot, 'audioFile'>,
  recordingsDir: string,
): string | undefined {
  if (!note.audioFile) return undefined;
  const resolved = path.resolve(note.audioFile);
  if (path.dirname(resolved) !== path.resolve(recordingsDir)) return undefined;
  return resolved;
}

function preview(text: string): Pick<CleanupNote, 'transcript' | 'transcriptTruncated'> {
  if (!text) return {};
  if (text.length <= TRANSCRIPT_PREVIEW_CHARS) return { transcript: text };
  return { transcript: text.slice(0, TRANSCRIPT_PREVIEW_CHARS), transcriptTruncated: true };
}

export type NoteCleanupState =
  | { listed: true; empty: boolean; reason?: string }
  | { listed: false; judged: boolean };

/**
 * Whether a note belongs in the list: its transcript came back empty, or the
 * current verdict says there is nothing worth keeping. `judged: false` when
 * the note has no current verdict yet. The scan and the delete both use
 * this, so a delete re-checks what the list showed.
 */
export function noteCleanupState(
  note: Pick<NoteSnapshot, 'id' | 'transcript' | 'hasNotes'>,
  verdicts: CleanupVerdictStore,
): NoteCleanupState {
  // A missing transcript (not synced yet, damaged folder) says nothing.
  if (note.transcript === undefined) return { listed: false, judged: true };
  const text = note.transcript.trim();
  if (text === '') return { listed: true, empty: true };
  // A moment the user flagged while recording is worth keeping, whatever the
  // model would say; such a note is never sent to it.
  if (note.hasNotes) return { listed: false, judged: true };
  const verdict = verdicts.get(note.id, text);
  if (!verdict) return { listed: false, judged: false };
  if (verdict.keep) return { listed: false, judged: true };
  return { listed: true, empty: false, reason: verdict.reason };
}

export function toCleanupNote(
  note: NoteSnapshot,
  state: Extract<NoteCleanupState, { listed: true }>,
  opts: Pick<CleanupScanOptions, 'recordingsDir' | 'isBusyAudio'>,
): CleanupNote {
  const audio = localAudioOf(note, opts.recordingsDir);
  let audioSize: number | undefined;
  if (audio !== undefined) {
    try {
      audioSize = fs.statSync(audio).size;
    } catch {
      // Not on this device.
    }
  }
  const audioLocal = audioSize !== undefined;
  const text = (note.transcript ?? '').trim();
  // The audio's own header first; a transcript's segment headers also give
  // the length when the audio is only in Drive; a size estimate comes last.
  let duration: Pick<CleanupNote, 'durationSeconds' | 'durationEstimated'> =
    audio !== undefined && audioSize !== undefined ? audioDuration(audio, audioSize) : {};
  if (duration.durationSeconds === undefined || duration.durationEstimated) {
    const fromTranscript = transcriptDurationSeconds(text);
    if (fromTranscript !== undefined) duration = { durationSeconds: fromTranscript };
  }
  const summary = (note.summary ?? '').trim();
  // Checked by path even when the audio is only in Drive: a regenerate or
  // merge that downloads it first is keyed by that path.
  const busy = audio !== undefined && opts.isBusyAudio(audio);
  return {
    kind: 'note',
    id: note.id,
    folderPath: note.folderPath,
    title: note.title,
    createdAt: note.createdAt,
    generationId: note.generationId,
    ...preview(text),
    empty: state.empty,
    ...(state.reason !== undefined ? { reason: state.reason } : {}),
    ...(summary ? { summary: summary.slice(0, SUMMARY_PREVIEW_CHARS) } : {}),
    ...duration,
    transcriptChars: text.length,
    speakers: countSpeakers(text),
    hasNotes: note.hasNotes,
    audioLocal,
    ...(busy ? { busy } : {}),
  };
}

export async function scanCleanup(opts: CleanupScanOptions): Promise<CleanupScan> {
  const items: CleanupItem[] = [];
  const unjudged: UnjudgedNote[] = [];
  let judgedCount = 0;
  // Recordings some note points at; whatever is left was never transcribed.
  const noted = new Set<string>();

  for (const id of listNoteIds(opts.transcriptionsDir)) {
    const note = readNoteSnapshot(opts.transcriptionsDir, id);
    if (!note) continue;
    const audio = localAudioOf(note, opts.recordingsDir);
    if (audio) noted.add(audio);
    const state = noteCleanupState(note, opts.verdicts);
    if (!state.listed) {
      if (state.judged) judgedCount++;
      else unjudged.push({ id, ...(audio ? { audioPath: audio } : {}) });
      continue;
    }
    if (!state.empty) judgedCount++;
    items.push(toCleanupNote(note, state, opts));
  }

  let files: string[] = [];
  try {
    files = fs.readdirSync(opts.recordingsDir);
  } catch {
    // No recordings directory: notes only.
  }
  for (const file of files) {
    const filePath = path.join(opts.recordingsDir, file);
    if (noted.has(path.resolve(filePath))) continue;
    const recording = await evaluateRecording(filePath, opts);
    if (recording) items.push(recording);
  }

  items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return { items, unjudged, judgedCount };
}

/**
 * A local recording with no note: never transcribed, or transcribed to
 * nothing by a version that kept no note. Undefined when it is busy,
 * missing, not a recording, or belongs to a note (even one not synced here
 * yet).
 */
export async function evaluateRecording(
  filePath: string,
  opts: Pick<CleanupScanOptions, 'readSidecar' | 'isBusyAudio' | 'isTranscribing'>,
): Promise<CleanupRecording | undefined> {
  const file = path.basename(filePath);
  // Dotfiles include an interrupted header remux's temp copy.
  if (file.startsWith('.') || isTranscriptionTempFile(file)) return undefined;
  const ext = path.extname(file);
  if (!isSupportedAudioExtension(ext)) return undefined;
  const transcribing = opts.isTranscribing?.(filePath) === true;
  if (!transcribing && opts.isBusyAudio(filePath)) return undefined;
  let stats: fs.Stats;
  try {
    stats = fs.statSync(filePath);
  } catch {
    return undefined;
  }
  if (!stats.isFile()) return undefined;

  const sidecar = await opts.readSidecar(filePath).catch(() => null);
  if (sidecar?.transcriptionPath) return undefined;
  const sidecarText =
    typeof sidecar?.transcript === 'string' ? sidecar.transcript.trim() : undefined;
  // Text kept only in a legacy sidecar has no note to judge it with.
  if (sidecarText) return undefined;

  const duration = audioDuration(filePath, stats.size);
  const parts = path.basename(file, ext).split('_');
  parts.pop();
  const empty = sidecarText === '';
  return {
    kind: 'recording',
    path: filePath,
    title: parts.join('_') || 'Untitled',
    createdAt: stats.birthtime.toISOString(),
    size: stats.size,
    ...duration,
    ...(transcribing ? { transcribing } : {}),
    empty,
    deletable: isDeletableRecording({
      transcribing,
      empty,
      durationSeconds: duration.durationSeconds,
    }),
  };
}
