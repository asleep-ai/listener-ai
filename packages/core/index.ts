import { renderMeetingSections } from '../../src/meetingRecord.ts';

export interface Meeting {
  id: string;
  title: string;
  transcribedAt: string;
  summary: string;
  keyPoints: string[];
  actionItems: string[];
  transcript: string;
  audioUri?: string;
  durationMs?: number;
  origin: 'mobile' | 'drive';
  transcriptCutoffMismatch?: boolean;
  driveAudio?: { id: string; name: string; size: number; md5: string };
  driveRevision?: string;
  published?: boolean;
}
export function formatReport(note: Meeting): string {
  if (
    (note.origin === 'mobile' && note.published) ||
    note.transcriptCutoffMismatch ||
    !note.summary.trim()
  )
    throw new Error('This report is unavailable for sharing.');
  return [note.title, '', ...renderMeetingSections(note)].join('\n').trim();
}
export function search(notes: Meeting[], query: string): Meeting[] {
  const term = query.trim().normalize().toLowerCase();
  return notes
    .filter(
      (n) =>
        !term ||
        [n.title, n.summary, ...n.actionItems, ...n.keyPoints, n.transcript].some((s) =>
          s.normalize().toLowerCase().includes(term),
        ),
    )
    .sort((a, b) => b.transcribedAt.localeCompare(a.transcribedAt));
}
function basename(uri: string) {
  return uri.slice(uri.lastIndexOf('/') + 1);
}
export function recording(audioUri: string, durationMs: number, createdAt: number): Meeting {
  const date = new Date(createdAt);
  const suffix = basename(audioUri)
    .replace(/\.m4a$/i, '')
    .replace(/[^a-z0-9]/gi, '');
  return {
    id: date.toISOString().replaceAll(':', '-') + '_Mobile_' + suffix,
    title: 'Recording · ' + date.toLocaleString(),
    transcribedAt: date.toISOString(),
    audioUri,
    durationMs,
    summary: '',
    transcript: '',
    keyPoints: [],
    actionItems: [],
    origin: 'mobile',
  };
}
export function recover(
  saved: Meeting[],
  files: { audioUri: string; createdAt: number; durationMs?: number }[],
): Meeting[] {
  const pending = new Map(files.map((f) => [basename(f.audioUri), f]));
  const notes = saved.map((n) => {
    const name = basename(n.audioUri ?? '');
    const file = pending.get(name);
    if (!file) return n;
    pending.delete(name);
    if (
      n.audioUri === file.audioUri &&
      (file.durationMs === undefined || n.durationMs === file.durationMs)
    )
      return n;
    return { ...n, audioUri: file.audioUri, durationMs: file.durationMs ?? n.durationMs };
  });
  return [
    ...notes,
    ...Array.from(pending.values(), (f) => recording(f.audioUri, f.durationMs ?? 0, f.createdAt)),
  ];
}
