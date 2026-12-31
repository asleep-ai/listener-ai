interface Recorder {
  uri: string | null;
  isRecording: boolean;
  prepareToRecordAsync(): Promise<void>;
  record(): void;
  stop(): Promise<void>;
  getStatus(): { durationMillis: number; isRecording: boolean; canRecord: boolean };
}

interface Events {
  enable(): Promise<void>;
  disable(): Promise<void>;
  save(uri: string, startedAt: number): void;
  error(message: string): void;
  changed(): void;
}

interface Completion {
  url: string | null;
  hasError: boolean;
  mediaServicesDidReset?: boolean;
}

export const microphoneDenied = 'Allow microphone access in Settings to record meetings.';

export function createSession(recorder: Recorder, events: Events) {
  const state = { busy: false, recording: false, durationMs: 0, paused: false };
  let uri: string | null = null;
  let interrupted = false;
  let startedAt = 0;

  async function release() {
    uri = null;
    state.recording = false;
    state.paused = false;
    state.durationMs = 0;
    try {
      await events.disable();
    } catch {
      events.error('Unable to reset the audio session.');
    } finally {
      state.busy = false;
      events.changed();
    }
  }

  async function start() {
    if (state.busy || state.recording) return;
    state.busy = true;
    interrupted = false;
    events.changed();
    let prepared = false;
    try {
      await events.enable();
      await recorder.prepareToRecordAsync();
      prepared = true;
      uri = recorder.uri;
      if (!uri) throw new Error('Missing audio destination');
      startedAt = Date.now();
      recorder.record();
      if (!recorder.isRecording) throw new Error('Microphone unavailable');
      state.recording = true;
      state.busy = false;
      events.changed();
    } catch (error) {
      if (prepared) await recorder.stop().catch(() => {});
      await release();
      events.error(
        error instanceof Error && error.message === microphoneDenied
          ? microphoneDenied
          : 'Unable to start recording. Check the microphone and available space.',
      );
    }
  }

  function poll() {
    if (!state.recording || state.busy) return;
    const status = recorder.getStatus();
    state.paused = !status.isRecording;
    interrupted ||= state.paused && status.canRecord;
    // Both native recorders reset their counters at stop, before delivering the event.
    state.durationMs = Math.max(state.durationMs, status.durationMillis);
    events.changed();
  }

  async function finalize() {
    try {
      if (!uri) throw new Error('Missing recording');
      events.save(uri, startedAt);
      if (interrupted)
        events.error('Recording was interrupted. Check the saved audio before using it.');
    } catch {
      events.error(
        'Unable to save this recording. Any remaining audio will be checked on restart.',
      );
    } finally {
      await release();
    }
  }

  // Android's notification can stop the recorder independently of the UI.
  async function finished(status: Completion) {
    if (!state.recording || (status.url && status.url !== uri)) return;
    interrupted ||= status.hasError || !!status.mediaServicesDidReset;
    if (state.busy) return;
    // Android MediaRecorder.onError can leave its service and native handle active.
    if (status.hasError && recorder.getStatus().canRecord && !status.mediaServicesDidReset) {
      await stop();
      return;
    }
    state.busy = true;
    events.changed();
    await finalize();
  }

  async function stop() {
    if (state.busy || !state.recording) return;
    poll();
    state.busy = true;
    events.changed();
    try {
      await recorder.stop();
    } catch {
      if (recorder.isRecording) {
        state.busy = false;
        events.changed();
        events.error('Recording is still running. Try stopping again.');
        return;
      }
      interrupted = true;
    }
    await finalize();
  }

  return { state, start, stop, poll, finished };
}
