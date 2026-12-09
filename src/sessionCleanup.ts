// Finds recordings that are too short or produced no transcript, so the
// recordings list can offer to delete them in one step. Pure apart from
// reading the recordings directory and note folders; the caller supplies the
// sidecar reader, duration probe and busy check so this stays testable
// without Electron.

import * as fs from 'fs';
import * as path from 'path';
import { isSupportedAudioExtension, isTranscriptionTempFile } from './audioFormats';
import { NOTES_JSON_FILE, TRANSCRIPT_FILE, parseLiveNotesField } from './outputService';

export type CleanupReason = 'short' | 'empty-transcript';

export interface CleanupCandidate {
  path: string;
  title: string;
  createdAt: string;
  size: number;
  /** Seconds, from the file header when it has one, else estimated from size. */
  durationSeconds?: number;
  durationEstimated?: boolean;
  /** A transcription is running for it right now; it cannot be deleted. */
  transcribing?: boolean;
  /** Whether a transcription ran (its text may still be empty). */
  transcribed: boolean;
  /** Transcript text, trimmed and capped at TRANSCRIPT_PREVIEW_CHARS, so the
   * user can judge the recording before deleting it. */
  transcript?: string;
  transcriptTruncated?: boolean;
  reasons: CleanupReason[];
  /** The recording carries flagged notes. */
  hasNotes: boolean;
}

/** Most transcript text sent to the dialog per recording. */
export const TRANSCRIPT_PREVIEW_CHARS = 4000;

/** Threshold choices the dialog offers; the first is the default. */
export const CLEANUP_THRESHOLD_SECONDS = [60, 30, 120, 300] as const;

// The app records Opus/WebM at 64 kbps (8000 bytes per second). Used when a
// file has no Duration in its header (ffmpeg missing, or a recording whose
// header remux never ran), and to skip probing files that are clearly long.
// Other formats are never estimated.
export const OPUS_BYTES_PER_SECOND = 8000;
const ESTIMATED_EXTENSIONS = new Set(['.webm', '.opus', '.ogg']);

export function estimateDurationSeconds(sizeBytes: number, ext: string): number | undefined {
  if (!ESTIMATED_EXTENSIONS.has(ext.toLowerCase())) return undefined;
  return sizeBytes / OPUS_BYTES_PER_SECOND;
}

/** Parses `Duration: HH:MM:SS.xx` from ffmpeg's stderr; `N/A` gives undefined. */
export function parseFfmpegDuration(stderr: string): number | undefined {
  const match = stderr.match(/Duration: (\d+):(\d{2}):(\d{2}(?:\.\d+)?)/);
  if (!match) return undefined;
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
}

export function classifyCleanup(
  input: { durationSeconds?: number; transcribed: boolean; transcriptText?: string },
  thresholdSeconds: number,
): CleanupReason[] {
  const reasons: CleanupReason[] = [];
  if (input.durationSeconds !== undefined && input.durationSeconds < thresholdSeconds) {
    reasons.push('short');
  }
  // Only a transcription that ran and came back blank counts as empty; a
  // recording never transcribed may hold a whole meeting.
  if (input.transcribed && (input.transcriptText ?? '').trim() === '') {
    reasons.push('empty-transcript');
  }
  return reasons;
}

export interface CleanupSidecar {
  transcriptionPath?: string;
  transcript?: string;
  liveNotes?: unknown[];
}

export interface FindCleanupOptions {
  recordingsDir: string;
  thresholdSeconds: number;
  readSidecar(audioPath: string): Promise<CleanupSidecar | null>;
  /** Header duration in seconds, or undefined when unknown. */
  probeDuration?(audioPath: string): Promise<number | undefined>;
  /** Recording in progress or used by a running job: never offered. */
  isBusy(audioPath: string): boolean;
  /** A transcription is running for it: listed (marked) but not deletable. */
  isTranscribing?(audioPath: string): boolean;
  isContainedTranscriptionPath(folderPath: string | undefined): folderPath is string;
}

function readTranscript(folderPath: string): string | undefined {
  try {
    return fs.readFileSync(path.join(folderPath, TRANSCRIPT_FILE), 'utf-8');
  } catch {
    return undefined;
  }
}

function folderHasNotes(folderPath: string): boolean {
  try {
    const raw = fs.readFileSync(path.join(folderPath, NOTES_JSON_FILE), 'utf-8');
    return (parseLiveNotesField(raw)?.length ?? 0) > 0;
  } catch {
    return false;
  }
}

export type EvaluateCleanupOptions = Omit<FindCleanupOptions, 'recordingsDir'>;

/**
 * Evaluates one recording; undefined when it is busy, missing, not a
 * recording, or neither short nor empty. The scan and the batch delete both
 * use this, so a delete re-checks what the list showed.
 */
export async function evaluateCleanupCandidate(
  filePath: string,
  opts: EvaluateCleanupOptions,
): Promise<CleanupCandidate | undefined> {
  const file = path.basename(filePath);
  // Dotfiles include an interrupted header remux's temp copy.
  if (file.startsWith('.') || isTranscriptionTempFile(file)) return undefined;
  const ext = path.extname(file);
  if (!isSupportedAudioExtension(ext)) return undefined;
  const transcribing = opts.isTranscribing?.(filePath) === true;
  if (!transcribing && opts.isBusy(filePath)) return undefined;
  let stats: fs.Stats;
  try {
    stats = fs.statSync(filePath);
  } catch {
    return undefined;
  }
  if (!stats.isFile()) return undefined;

  // Quiet speech compresses well below 64 kbps, so the size estimate tends
  // to understate the length. An estimate at or above the threshold is
  // therefore long enough and skips the probe; only possibly-short files pay
  // for an ffmpeg spawn.
  const estimate = estimateDurationSeconds(stats.size, ext);
  let durationSeconds =
    stats.size === 0
      ? 0
      : estimate !== undefined && estimate >= opts.thresholdSeconds
        ? undefined
        : await opts.probeDuration?.(filePath);
  let durationEstimated = false;
  if (durationSeconds === undefined) {
    durationSeconds = estimate;
    durationEstimated = durationSeconds !== undefined;
  }

  const sidecar = await opts.readSidecar(filePath).catch(() => null);
  const folder = opts.isContainedTranscriptionPath(sidecar?.transcriptionPath)
    ? sidecar!.transcriptionPath
    : undefined;
  const folderTranscript = folder !== undefined ? readTranscript(folder) : undefined;
  // A note folder that is gone (deleted, or not synced yet) says nothing
  // about the transcript, so it never counts as empty on its own.
  const transcribed = folderTranscript !== undefined || typeof sidecar?.transcript === 'string';
  const transcriptText = folderTranscript ?? sidecar?.transcript;

  const reasons = classifyCleanup(
    { durationSeconds, transcribed, transcriptText },
    opts.thresholdSeconds,
  );
  if (reasons.length === 0) return undefined;

  const hasNotes =
    (sidecar?.liveNotes?.length ?? 0) > 0 || (folder !== undefined && folderHasNotes(folder));
  const parts = path.basename(file, ext).split('_');
  parts.pop();
  return {
    path: filePath,
    title: parts.join('_') || 'Untitled',
    createdAt: stats.birthtime.toISOString(),
    size: stats.size,
    ...(durationSeconds !== undefined ? { durationSeconds } : {}),
    ...(durationEstimated ? { durationEstimated } : {}),
    reasons,
    hasNotes,
    transcribed,
    ...(transcribing ? { transcribing } : {}),
    ...transcriptPreview(transcriptText),
  };
}

function transcriptPreview(
  text: string | undefined,
): Pick<CleanupCandidate, 'transcript' | 'transcriptTruncated'> {
  const trimmed = (text ?? '').trim();
  if (!trimmed) return {};
  if (trimmed.length <= TRANSCRIPT_PREVIEW_CHARS) return { transcript: trimmed };
  return { transcript: trimmed.slice(0, TRANSCRIPT_PREVIEW_CHARS), transcriptTruncated: true };
}

export async function findCleanupCandidates(opts: FindCleanupOptions): Promise<CleanupCandidate[]> {
  let files: string[];
  try {
    files = fs.readdirSync(opts.recordingsDir);
  } catch {
    return [];
  }
  const candidates: CleanupCandidate[] = [];
  for (const file of files) {
    const candidate = await evaluateCleanupCandidate(path.join(opts.recordingsDir, file), opts);
    if (candidate) candidates.push(candidate);
  }
  candidates.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return candidates;
}
