import { execFile } from 'child_process';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { promisify } from 'util';
import { app, dialog, ipcMain } from 'electron';
import { extensionForMimeType } from '../audioFormats';
import { withMeetingLock } from '../meetingLock';
import {
  META_JSON,
  formatTimestamp,
  getTranscriptionsDir,
  listTranscriptions,
  sanitizeForPath,
  saveTranscription,
} from '../outputService';
import { reportError } from '../sentry';
import { concatAudioFiles } from '../services/audioConcatService';
import { liveReadLeases, withAudioReadLease } from '../services/localAudioStorage';
import { metadataService } from '../services/metadataService';
import { withNoteOperation } from '../noteOperationQueue';
import { type TranscriptionJobHandle, pathKeys, transcriptionJobs } from '../transcriptionJobs';
import { backgroundOperations, operationTarget } from './backgroundOperations';
import { notCloudAudio } from './transcription';
import type { IpcContext } from './types';

const execFileAsync = promisify(execFile);

export function register(ctx: IpcContext): void {
  // Permanently removes a meeting: audio file, metadata JSON, and the
  // transcription folder (if one exists). Containment-checks every path
  // before touching disk so a buggy or compromised renderer can't aim
  // fs.rmSync at arbitrary locations. Triggers a Drive sync immediately
  // afterward so the Phase 3C tombstone propagation kicks in -- otherwise
  // the user wouldn't see the deletion mirrored on their other devices
  // until the next 60s timer tick.
  ipcMain.handle('delete-meeting', async (_, audioFilePath: string) => {
    try {
      if (!audioFilePath || typeof audioFilePath !== 'string') {
        return { success: false as const, error: 'Invalid audio file path' };
      }
      const recordingsDir = path.join(app.getPath('userData'), 'recordings');
      const resolved = path.resolve(audioFilePath);
      if (!resolved.startsWith(recordingsDir + path.sep)) {
        return { success: false as const, error: 'Path is outside the recordings directory' };
      }

      // The recording still being written is listed like any other file, but
      // deleting it unlinks the open file: capture continues into nothing and
      // the stopped recording is gone, so its transcription fails with ENOENT.
      const activePath = ctx.getActiveRecordingPath();
      if (activePath && pathKeys(activePath).some((key) => pathKeys(resolved).includes(key))) {
        return {
          success: false as const,
          error: 'This recording is still in progress. Stop recording before deleting it.',
        };
      }

      // Pull metadata first so we know whether to clean up a transcription
      // folder. Missing metadata is fine (raw recording never transcribed).
      const meta = await metadataService.getMetadata(resolved);
      if (meta?.transcriptionPath && ctx.isContainedTranscriptionPath(meta.transcriptionPath)) {
        try {
          await withMeetingLock(meta.transcriptionPath, () =>
            fs.rmSync(meta.transcriptionPath!, { recursive: true, force: true }),
          );
        } catch (err) {
          console.error('Failed to remove transcription folder:', err);
          // Continue -- audio cleanup still useful even if folder rm partially failed.
        }
      }

      try {
        fs.rmSync(resolved, { force: true });
      } catch (err) {
        console.error('Failed to remove audio file:', err);
      }

      await metadataService.deleteMetadata(resolved);

      // Refresh the renderer's list immediately; auto-sync to Drive in the
      // background so the deletion propagates to other devices via tombstone.
      const mainWindow = ctx.getMainWindow();
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('recordings-changed');
      }
      ctx.maybeAutoSync();

      return { success: true as const };
    } catch (error) {
      console.error('delete-meeting failed:', error);
      reportError(error, { operation: 'meeting.delete', severity: 'warning' });
      return {
        success: false as const,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });

  // Permanently removes a saved note listed without a recording row (its
  // audio is only in Drive, gone, or shared with another note). The note
  // folder always goes; its local audio and sidecar go too unless another
  // note still uses that audio. Drive sync then tombstones the folder.
  ipcMain.handle('delete-note', async (_, folderPath: unknown) => {
    try {
      const result = await deleteNote(ctx, folderPath);
      if (result.success) {
        notifyRecordingsChanged(ctx);
        ctx.maybeAutoSync();
      }
      return result;
    } catch (error) {
      console.error('delete-note failed:', error);
      reportError(error, { operation: 'meeting.delete', severity: 'warning' });
      return {
        success: false as const,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });

  ipcMain.handle('export-recording-m4a', async (_, srcPath: string) => {
    try {
      if (!srcPath || typeof srcPath !== 'string') {
        return { success: false, error: 'Invalid source path' };
      }
      // Containment: the renderer is trusted today, but bound srcPath to the
      // recordings directory so a future renderer bug can't transcode arbitrary
      // local files. realpath resolves symlinks before the prefix check.
      const recordingsDir = path.join(app.getPath('userData'), 'recordings');
      const resolvedRoot = await fs.promises.realpath(recordingsDir).catch(() => recordingsDir);
      // A recording kept only in Google Drive: the destination is asked for
      // first (while the window that asked is there), then the download and
      // encode run in main without it.
      const cloudOnly =
        !fs.existsSync(srcPath) &&
        !!ctx.restoreCloudAudio &&
        (await realDir(srcPath)) === resolvedRoot;
      let resolvedSrc = path.resolve(srcPath);
      if (!cloudOnly) {
        try {
          resolvedSrc = await fs.promises.realpath(srcPath);
        } catch {
          return { success: false, error: 'Source recording not found' };
        }
        if (!resolvedSrc.startsWith(resolvedRoot + path.sep)) {
          return { success: false, error: 'Source path is outside the recordings directory' };
        }
      }

      // The read lease spans the save dialog and the encode, so "free up
      // space" cannot remove the source while the user picks a destination.
      return await withAudioReadLease(app.getPath('userData'), path.resolve(srcPath), async () => {
        const ffmpegPath = await ctx.ffmpegManager.ensureFFmpeg();
        if (!ffmpegPath) {
          return {
            success: false,
            code: 'ffmpeg-missing',
            error: 'FFmpeg is required for M4A export.',
          };
        }

        const baseName = path.basename(resolvedSrc, path.extname(resolvedSrc));
        const dialogOptions = {
          title: 'Export recording as M4A',
          defaultPath: `${baseName}.m4a`,
          filters: [{ name: 'M4A Audio', extensions: ['m4a'] }],
        };
        const mainWindow = ctx.getMainWindow();
        const saveResult = mainWindow
          ? await dialog.showSaveDialog(mainWindow, dialogOptions)
          : await dialog.showSaveDialog(dialogOptions);
        if (saveResult.canceled || !saveResult.filePath) {
          return { canceled: true };
        }
        const destPath = saveResult.filePath;
        // The file the encode reads, as the lease names it (lexical path).
        let sourcePath = path.resolve(srcPath);
        if (cloudOnly) {
          const restored = await ctx.restoreCloudAudio!(srcPath);
          if (!restored.success && notCloudAudio(restored.code)) {
            return { success: false, error: 'Source recording not found' };
          }
          if (!restored.success) {
            return { success: false, error: `Couldn't download audio: ${restored.error}` };
          }
          // The restored file, which may not be `srcPath` (an earlier restored
          // copy, or a numbered name when `srcPath` holds other audio).
          if (restored.success) sourcePath = path.resolve(restored.path);
          resolvedSrc = await fs.promises.realpath(sourcePath);
          if (!resolvedSrc.startsWith(resolvedRoot + path.sep)) {
            return { success: false, error: 'Source path is outside the recordings directory' };
          }
        }
        // Write to a sibling temp file and atomically rename on success so a
        // failed encode never overwrites the user's picked path with a partial.
        const tmpPath = `${destPath}.partial`;

        try {
          // Force -f ipod (M4A muxer) because the `.partial` extension defeats
          // ffmpeg's format-by-extension detection otherwise. The file read
          // holds its own lease too: a restore can return another path.
          await withAudioReadLease(app.getPath('userData'), sourcePath, () =>
            execFileAsync(ffmpegPath, [
              '-y',
              '-loglevel',
              'error',
              '-i',
              resolvedSrc,
              '-vn',
              '-c:a',
              'aac',
              '-b:a',
              '128k',
              '-movflags',
              '+faststart',
              '-f',
              'ipod',
              tmpPath,
            ]),
          );
          await fs.promises.rename(tmpPath, destPath);
        } catch (encodeError) {
          await fs.promises.unlink(tmpPath).catch(() => {});
          throw encodeError;
        }

        return { success: true, path: destPath };
      });
    } catch (error) {
      console.error('Error exporting M4A:', error);
      reportError(error, { operation: 'recording.exportM4a', severity: 'warning' });
      // execFileAsync rejections carry stderr on the error object — surface it
      // so renderer-side toasts aren't reduced to "Command failed".
      const stderr = (error as { stderr?: string } | null)?.stderr;
      const baseMessage = error instanceof Error ? error.message : String(error);
      const message = stderr ? `${baseMessage.split('\n')[0]} — ${stderr.trim()}` : baseMessage;
      return { success: false, error: message };
    }
  });

  // Merge multiple recordings: concat audio files, then run the standard
  // transcription pipeline on the merged file. Originals are left untouched.
  // Resolves source folder names from per-recording metadata so the merged note's
  // `mergedFrom` frontmatter (and "Sources" body section) can reference them.
  //
  // Single-flight: a second click while a merge is running returns
  // `{ code: 'merge-busy' }` rather than racing against the in-flight one for
  // the shared geminiService and the merged-output filename slot. The running
  // merge is a job in the main-owned registry, so a reloaded renderer can find
  // it and keep showing its progress and result.
  ipcMain.handle('merge-recordings', async (_, opts: { paths: string[]; title?: string }) => {
    if (transcriptionJobs.hasActive('merge')) {
      return {
        success: false,
        code: 'merge-busy',
        error: 'Another merge is already running. Wait for it to finish.',
      };
    }
    const sourcePaths = Array.isArray(opts?.paths)
      ? opts.paths.filter((p): p is string => typeof p === 'string')
      : [];
    const title = typeof opts?.title === 'string' ? opts.title.trim() : '';
    const { job, promise } = transcriptionJobs.start(
      { kind: 'merge', sourcePaths, ...(title ? { title } : {}) },
      (handle) => runMerge(ctx, opts, handle),
    );
    const result = await promise;
    return { ...result, jobId: job.id };
  });
}

async function runMerge(
  ctx: IpcContext,
  opts: { paths: string[]; title?: string },
  handle: TranscriptionJobHandle,
) {
  const sendProgress = (percent: number, message: string) => {
    handle.progress(percent, message);
    const mainWindow = ctx.getMainWindow();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('transcription-progress', {
        percent,
        message,
        jobId: handle.id,
      });
    }
  };
  try {
    const inputPaths = Array.isArray(opts?.paths) ? opts.paths : [];
    if (inputPaths.length < 2) {
      return { success: false, error: 'At least 2 recordings are required to merge' };
    }

    // Ensure recordings dir exists before realpath so symlink resolution can't
    // throw on a fresh install. Containment: every input must then resolve
    // inside that directory.
    const recordingsDir = path.join(app.getPath('userData'), 'recordings');
    await fs.promises.mkdir(recordingsDir, { recursive: true });
    const resolvedRoot = await fs.promises.realpath(recordingsDir);
    const resolvedInputs: string[] = [];
    // Read leases name each verified input by its lexical path: a lease on a
    // realpath outside the data path as configured (a symlinked data
    // directory) is skipped, leaving the input unguarded.
    const leasePaths: string[] = [];
    for (const p of inputPaths) {
      if (typeof p !== 'string' || !p) {
        return { success: false, error: 'Invalid input path' };
      }
      // A source kept only in Google Drive is downloaded first, inside this
      // job, so the merge does not depend on the window that requested it.
      // The restore may return another verified file than `p` (an earlier
      // restored copy, or a numbered name when `p` holds other audio); that
      // file is the source, never whatever now sits at `p`.
      let source = p;
      if (!fs.existsSync(p) && ctx.restoreCloudAudio && (await realDir(p)) === resolvedRoot) {
        sendProgress(0, 'Downloading audio from Google Drive...');
        const restored = await ctx.restoreCloudAudio(p);
        if (!restored.success && !notCloudAudio(restored.code)) {
          return { success: false, error: `Couldn't download audio: ${restored.error}` };
        }
        if (restored.success) source = restored.path;
      }
      let resolved: string;
      try {
        resolved = await fs.promises.realpath(source);
      } catch {
        return { success: false, error: `Recording not found: ${path.basename(p)}` };
      }
      if (!resolved.startsWith(resolvedRoot + path.sep)) {
        return { success: false, error: 'Source path is outside the recordings directory' };
      }
      resolvedInputs.push(resolved);
      leasePaths.push(path.resolve(source));
    }

    const geminiService = ctx.ensureGeminiService();
    if (!geminiService) {
      return { success: false, error: ctx.formatAiCredentialsError() };
    }

    const ffmpegPath = await ctx.ffmpegManager.ensureFFmpeg();
    if (!ffmpegPath) {
      return {
        success: false,
        code: 'ffmpeg-missing',
        error: 'FFmpeg is required to merge recordings.',
      };
    }

    const rawTitle = opts.title?.trim() || 'Merged Meeting';
    const safeTitle = sanitizeForPath(rawTitle) || 'Merged Meeting';
    // Always emit webm/opus -- matches MediaRecorder native output and survives
    // the stream-copy fast path when all inputs are also webm. UUID suffix
    // avoids collisions when two merges with the same title start in the same
    // second (formatTimestamp is second-granularity).
    const mergedExt = extensionForMimeType('audio/webm');
    const mergedAudioPath = path.join(
      recordingsDir,
      `${safeTitle}_${formatTimestamp()}_${randomUUID().slice(0, 8)}.${mergedExt}`,
    );
    handle.update({ mergedAudioPath });

    sendProgress(5, 'Merging audio files...');

    // Run the metadata lookup concurrently with the ffmpeg concat -- they're
    // independent and concat is the long pole, so the metadata reads are free.
    // Recordings without a transcription contribute nothing to mergedFrom; we
    // also drop entries whose transcription folder no longer exists on disk
    // so the merged note's Sources section never references stale ghosts.
    const dataPath = app.getPath('userData');
    const leasedConcat = leasePaths.reduceRight<() => Promise<unknown>>(
      (inner, input) => () => withAudioReadLease(dataPath, input, inner),
      () =>
        concatAudioFiles({ ffmpegPath, inputPaths: resolvedInputs, outputPath: mergedAudioPath }),
    );
    const [, metas] = await Promise.all([
      // Every source holds a read lease for the whole concat.
      leasedConcat(),
      Promise.all(resolvedInputs.map((p) => metadataService.getMetadata(p))),
    ]);
    const sourceFolders = metas
      .filter((m): m is NonNullable<typeof m> => !!m?.transcriptionPath)
      .filter((m) => fs.existsSync(m.transcriptionPath!))
      .map((m) => path.basename(m.transcriptionPath!));

    sendProgress(15, 'Transcribing merged recording...');

    // Compress the transcription progress into 15-95% to leave room for the
    // concat phase at the start and the save phase at the end.
    const progressCallback = (percent: number, message: string) => {
      sendProgress(15 + Math.round(percent * 0.8), message);
    };

    const summaryPrompt = ctx.configService.getSummaryPrompt();
    const result = await geminiService.transcribeAudio(
      mergedAudioPath,
      progressCallback,
      summaryPrompt,
    );

    // User-supplied title takes precedence; only fall back to Gemini's
    // suggestion when the user didn't provide one. Gemini almost always
    // returns a suggestedTitle, so the previous order silently overrode the
    // user's --title flag / dialog input.
    const finalTitle = opts.title?.trim() || result.suggestedTitle || rawTitle;
    let transcriptionPath: string;
    let generationId: string | null;
    try {
      transcriptionPath = saveTranscription({
        title: finalTitle,
        result,
        audioFilePath: mergedAudioPath,
        dataPath: app.getPath('userData'),
        mergedFrom: sourceFolders,
      });
      handle.commit();
      generationId =
        JSON.parse(fs.readFileSync(path.join(transcriptionPath, META_JSON), 'utf-8'))
          .generationId ?? null;
      ctx.maybeAutoSync();
    } catch (error) {
      console.error('Failed to save merged transcription files:', error);
      reportError(error, { operation: 'recording.merge.save', severity: 'error' });
      const message = error instanceof Error ? error.message : String(error);
      ctx.notificationService.notifyTranscriptionFailed(
        'Merge failed: could not save the transcription.',
      );
      return { success: false, error: `Failed to save merged transcription: ${message}` };
    }

    try {
      await metadataService.saveMetadata(mergedAudioPath, {
        title: finalTitle,
        suggestedTitle: result.suggestedTitle,
        transcriptionPath,
        customFields: result.customFields,
        transcribedAt: new Date().toISOString(),
      });
    } catch (error) {
      // Metadata write is best-effort -- the transcription folder is the
      // source of truth. Log and continue rather than fail the merge.
      console.error('Failed to save merged metadata:', error);
    }

    sendProgress(100, 'Merge complete');

    ctx.notificationService.notifyTranscriptionComplete(finalTitle);
    return {
      success: true,
      data: result,
      mergedAudioPath,
      transcriptionPath,
      folderName: path.basename(transcriptionPath),
      generationId,
      mergedFrom: sourceFolders,
    };
  } catch (error) {
    console.error('Error merging recordings:', error);
    reportError(error, { operation: 'recording.merge', severity: 'error' });
    const stderr = (error as { stderr?: string } | null)?.stderr;
    const baseMessage = error instanceof Error ? error.message : String(error);
    const message = stderr ? `${baseMessage.split('\n')[0]} — ${stderr.trim()}` : baseMessage;
    ctx.notificationService.notifyTranscriptionFailed('Merge failed. Check the app for details.');
    return { success: false, error: message };
  }
}

// The resolved directory of a path whose file may not exist (yet).
function realDir(p: string): Promise<string | null> {
  return fs.promises.realpath(path.dirname(path.resolve(p))).catch(() => null);
}

function notifyRecordingsChanged(ctx: IpcContext): void {
  const mainWindow = ctx.getMainWindow();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('recordings-changed');
  }
}

// The recording still being written, or one something else reads: a header
// remux, a running transcription or merge job (including merge sources), or
// an audio read lease (M4A export, CLI transcription).
function isAudioBusy(ctx: IpcContext, audioFilePath: string): boolean {
  const resolved = path.resolve(audioFilePath);
  const activePath = ctx.getActiveRecordingPath();
  if (activePath && pathKeys(activePath).some((key) => pathKeys(resolved).includes(key))) {
    return true;
  }
  if (ctx.isAudioInUse?.(resolved)) return true;
  if (
    transcriptionJobs.findActive(resolved, 'transcribe') ||
    transcriptionJobs.findActive(resolved, 'merge')
  ) {
    return true;
  }
  return liveReadLeases(app.getPath('userData'), resolved) > 0;
}

// A "Download audio" restore of this note or its recording still running:
// deleting now would let it place an orphan recording afterwards.
function isRestoring(folderPath: string, audio: string | undefined): boolean {
  const targets = new Set([
    operationTarget(folderPath),
    ...(audio ? [operationTarget(audio)] : []),
  ]);
  return backgroundOperations
    .snapshot()
    .operations.some(
      (op) =>
        op.kind === 'local-audio-restore' && op.status === 'running' && targets.has(op.target),
    );
}

/** A note's `meta.audioFile` when it is the app's recording (a direct child of recordings/). */
function noteRecording(folderPath: string, recordingsDir: string): string | undefined {
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(folderPath, META_JSON), 'utf-8')) as {
      audioFile?: unknown;
    };
    if (typeof meta.audioFile !== 'string' || !meta.audioFile) return undefined;
    const resolved = path.resolve(meta.audioFile);
    return path.dirname(resolved) === path.resolve(recordingsDir) ? resolved : undefined;
  } catch {
    return undefined;
  }
}

type DeleteResult = { success: true } | { success: false; error: string };

async function deleteNote(ctx: IpcContext, folderPath: unknown): Promise<DeleteResult> {
  if (typeof folderPath !== 'string' || !folderPath) {
    return { success: false, error: 'Invalid note' };
  }
  const userData = app.getPath('userData');
  const transcriptionsDir = getTranscriptionsDir(userData);
  const recordingsDir = path.join(userData, 'recordings');
  const resolved = path.resolve(folderPath);
  // Only a note folder itself: a direct, non-hidden child of transcriptions/.
  if (
    path.dirname(resolved) !== path.resolve(transcriptionsDir) ||
    path.basename(resolved).startsWith('.') ||
    !ctx.isContainedTranscriptionPath(resolved)
  ) {
    return { success: false, error: 'Invalid note' };
  }

  // After any export or cutoff change of this note already queued, and
  // checked under the meeting lock so a regenerate swap or Drive download
  // cannot land between the check and the delete.
  const removed = await withNoteOperation(resolved, () =>
    withMeetingLock(resolved, (): DeleteResult & { audio?: string } => {
      if (!fs.existsSync(path.join(resolved, META_JSON))) {
        return { success: false, error: 'This note no longer exists.' };
      }
      const audio = noteRecording(resolved, recordingsDir);
      if ((audio && isAudioBusy(ctx, audio)) || isRestoring(resolved, audio)) {
        return {
          success: false,
          error: 'This recording is in use. Try again when it finishes.',
        };
      }
      fs.rmSync(resolved, { recursive: true, force: true });
      return { success: true, ...(audio ? { audio } : {}) };
    }),
  );
  if (!removed.success || !removed.audio) return removed.success ? { success: true } : removed;

  // Duplicates left by older regenerates share one recording: it stays with
  // the note that still uses it, and its sidecar follows that note.
  const audio = removed.audio;
  const other = (await listTranscriptions(userData, 0)).find(
    (note) =>
      path.resolve(note.folderPath) !== resolved &&
      noteRecording(note.folderPath, recordingsDir) === audio,
  );
  if (other) {
    const sidecar = await metadataService.getMetadata(audio).catch(() => null);
    if (sidecar?.transcriptionPath && path.resolve(sidecar.transcriptionPath) === resolved) {
      await metadataService
        .saveMetadata(audio, { transcriptionPath: other.folderPath })
        .catch(() => undefined);
    }
    return { success: true };
  }
  try {
    fs.rmSync(audio, { force: true });
  } catch (err) {
    console.error('Failed to remove audio file:', err);
  }
  await metadataService.deleteMetadata(audio);
  return { success: true };
}
