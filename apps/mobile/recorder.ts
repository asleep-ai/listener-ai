import { useEffect, useMemo, useReducer, useRef } from 'react';
import { Platform } from 'react-native';
import {
  RecordingPresets,
  requestNotificationPermissionsAsync,
  requestRecordingPermissionsAsync,
  setAudioModeAsync,
  useAudioRecorder,
} from 'expo-audio';
import { Directory, File, FileMode, Paths } from 'expo-file-system';
import { createSession, microphoneDenied } from './recorderSession.ts';
import { durationFromM4a } from './recorderDuration.ts';

function describeRecording(file: File, startedAt?: number) {
  let durationMs = 0;
  try {
    const handle = file.open(FileMode.ReadOnly);
    try {
      durationMs = durationFromM4a(file.size, (offset, size) => {
        handle.offset = offset;
        return handle.readBytesSync(size);
      });
    } finally {
      handle.close();
    }
  } catch {
    // Preserve the row when a file is temporarily unreadable, e.g. while locked.
  }
  // Some Android file systems report modification time as birth time.
  const createdAt =
    startedAt ??
    (Platform.OS === 'android' && file.modificationTime != null
      ? file.modificationTime - durationMs
      : (file.creationTime ?? (file.modificationTime ?? Date.now()) - durationMs));
  return { audioUri: file.uri, createdAt, durationMs };
}

// Expo writes straight to Documents, so even an unindexed file survives restart.
export function listRecordings() {
  const directory = new Directory(Paths.document, Platform.OS === 'ios' ? 'ExpoAudio' : 'Audio');
  if (!directory.exists) return [];
  return directory.list().flatMap((file) => {
    if (!(file instanceof File) || !/^recording-[\da-f-]+\.m4a$/i.test(file.name)) return [];
    return [describeRecording(file)];
  });
}

async function enable() {
  const permission = await requestRecordingPermissionsAsync();
  if (!permission.granted) throw new Error(microphoneDenied);
  if (Platform.OS === 'android' && Platform.Version >= 33) {
    await requestNotificationPermissionsAsync();
  }
  await setAudioModeAsync({
    playsInSilentMode: true,
    allowsRecording: true,
    allowsBackgroundRecording: true,
  });
}

export function useRecorder(
  onSaved: (audioUri: string, durationMs: number, createdAt: number) => void,
  onError: (message: string) => void,
) {
  const recorder = useAudioRecorder({
    ...RecordingPresets.HIGH_QUALITY,
    directory: 'document',
    numberOfChannels: 1,
    bitRate: 64000,
  });
  const callbacks = useRef({ onSaved, onError });
  useEffect(() => {
    callbacks.current = { onSaved, onError };
  }, [onSaved, onError]);
  const [, changed] = useReducer((value) => value + 1, 0);
  const session = useMemo(
    () =>
      createSession(recorder, {
        enable,
        disable: () =>
          setAudioModeAsync({ allowsRecording: false, allowsBackgroundRecording: false }),
        save(uri, startedAt) {
          const { audioUri, durationMs, createdAt } = describeRecording(new File(uri), startedAt);
          callbacks.current.onSaved(audioUri, durationMs, createdAt);
        },
        error: (message) => callbacks.current.onError(message),
        changed,
      }),
    [recorder],
  );

  useEffect(() => {
    const subscription = recorder.addListener('recordingStatusUpdate', (status) => {
      if (status.isFinished || status.hasError) void session.finished(status);
    });
    return () => subscription.remove();
  }, [recorder, session]);
  const { recording } = session.state;
  useEffect(() => {
    if (!recording) return;
    const timer = setInterval(session.poll, 500);
    return () => clearInterval(timer);
  }, [recording, session]);

  return { ...session.state, start: session.start, stop: session.stop };
}
