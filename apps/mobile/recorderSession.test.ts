import assert from 'node:assert/strict';
import test from 'node:test';
import { createSession } from './recorderSession.ts';

function fixture() {
  const saves: string[] = [];
  const starts: number[] = [];
  const errors: string[] = [];
  const calls: string[] = [];
  const status = { durationMillis: 0, isRecording: false, canRecord: true };
  const native = {
    uri: 'file:///first.m4a',
    get isRecording() {
      return status.isRecording;
    },
    prepareToRecordAsync: async () => {
      calls.push('prepare');
    },
    record: () => {
      calls.push('record');
      status.isRecording = true;
    },
    stop: async () => {
      calls.push('stop');
      status.isRecording = false;
    },
    getStatus: () => status,
  };
  const session = createSession(native, {
    enable: async () => {
      calls.push('enable');
    },
    disable: async () => {
      calls.push('disable');
    },
    save: (uri, startedAt) => {
      saves.push(uri);
      starts.push(startedAt);
    },
    error: (message) => errors.push(message),
    changed: () => {},
  });
  return { native, session, saves, starts, calls, errors, status };
}

test('duplicate taps and a native stop event racing the Stop button save once', async () => {
  const { native, session, saves, calls, status } = fixture();
  await Promise.all([session.start(), session.start()]);
  status.durationMillis = 4567;
  const stop = session.stop();
  session.finished({ url: native.uri, hasError: false });
  await Promise.all([stop, session.stop()]);
  assert.deepEqual(saves, [native.uri]);
  assert.deepEqual(calls, ['enable', 'prepare', 'record', 'stop', 'disable']);
});

test('recorder error closes the microphone before retaining partial audio', async () => {
  const { session, calls, saves, errors, status } = fixture();
  await session.start();
  status.durationMillis = 920;
  await session.finished({ url: null, hasError: true });
  assert.deepEqual(calls, ['enable', 'prepare', 'record', 'stop', 'disable']);
  assert.deepEqual(saves, ['file:///first.m4a']);
  assert.equal(errors.length, 1);
  assert.equal(status.isRecording, false);
});

test('notification stop hands off the original file and ignores stale events', async () => {
  const { native, session, saves, status } = fixture();
  await session.start();
  status.durationMillis = 1234;
  session.poll();
  status.durationMillis = 0;
  const original = native.uri;
  await session.finished({ url: original, hasError: false });
  native.uri = 'file:///next.m4a';
  await session.start();
  await session.finished({ url: original, hasError: false });
  assert.equal(session.state.recording, true);
  assert.deepEqual(saves, [original]);
});

test('interruption keeps Stop available and recovery uses original URI after media reset', async () => {
  const { native, session, saves, errors, status } = fixture();
  await session.start();
  status.isRecording = false;
  status.durationMillis = 900;
  session.poll();
  assert.equal(session.state.paused, true);
  const original = native.uri;
  native.uri = 'file:///replacement.m4a';
  await session.finished({ url: null, hasError: false, mediaServicesDidReset: true });
  assert.deepEqual(saves, [original]);
  assert.equal(errors.length, 1);
  assert.equal(session.state.recording, false);
});

test('prepare failure releases audio mode and permits retry', async () => {
  const { native, session, calls, saves, errors } = fixture();
  native.prepareToRecordAsync = async () => {
    throw new Error('native');
  };
  await session.start();
  assert.deepEqual(calls, ['enable', 'disable']);
  assert.equal(errors.length, 1);
  assert.deepEqual(saves, []);
  native.prepareToRecordAsync = async () => {};
  await session.start();
  assert.equal(session.state.recording, true);
});

test('failed stop with a still-running microphone permits another stop', async () => {
  const { native, session, saves, errors } = fixture();
  await session.start();
  native.stop = async () => {
    throw new Error('native');
  };
  await session.stop();
  assert.equal(errors.length, 1);
  assert.equal(session.state.recording, true);
  assert.equal(session.state.busy, false);
  assert.deepEqual(saves, []);
});

test('each recording keeps its start time across delayed notification stops', async (t) => {
  const { session, starts, native } = fixture();
  let now = 100;
  t.mock.method(Date, 'now', () => now);
  native.prepareToRecordAsync = async () => {
    now += 500;
  };
  await session.start();
  now = 3600000;
  await session.finished({ url: native.uri, hasError: false });
  await session.start();
  now += 8000;
  await session.stop();
  assert.deepEqual(starts, [600, 3600500]);
});
