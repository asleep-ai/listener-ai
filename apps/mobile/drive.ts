import type { Meeting } from '../../packages/core/index.ts';
import { parseTranscriptCutoff, resolveTranscriptCutoff } from '../../src/transcriptCutoff.ts';

const api = 'https://www.googleapis.com/drive/v3/files';
const upload = 'https://www.googleapis.com/upload/drive/v3/files';
const folder = 'application/vnd.google-apps.folder';
const mobileName = /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d\.\d{3}Z_Mobile_[a-zA-Z0-9]+$/;
const validId = /^[a-zA-Z0-9_-]+$/;
const audioExtension = /\.(webm|mp3|m4a|wav|ogg|flac|aac|wma|opus)$/i;
class InvalidNote extends Error {}

type Entry = {
  id: string;
  name: string;
  mimeType: string;
  version: string;
  size?: string;
  md5Checksum?: string;
  shared?: boolean;
  ownedByMe?: boolean;
  appProperties?: { listenerStage?: string };
};

function check(status: number) {
  if (status < 200 || status >= 300) throw new Error(`Google Drive (${status})`);
}

async function audioIdentity(uri: string) {
  const { File } = await import('expo-file-system');
  const file = new File(uri);
  return { size: file.size, md5: file.md5 };
}

async function uploadAudio(url: string, token: string, uri: string) {
  const { File } = await import('expo-file-system');
  const file = new File(uri);
  const result = await file
    .upload(url, {
      httpMethod: 'PUT',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'audio/mp4' },
    })
    .catch(() => {
      throw new Error('Drive audio upload failed.');
    });
  check(result.status);
  const { id, size, md5Checksum } = JSON.parse(result.body);
  if (!file.size || size !== String(file.size) || !md5Checksum || md5Checksum !== file.md5) {
    throw new Error('Drive could not verify the uploaded audio.');
  }
  return { id, size: file.size, md5: String(md5Checksum) };
}

export async function downloadDriveAudio(token: string, meeting: Meeting): Promise<string> {
  const audio = meeting.driveAudio;
  const ext = audio?.name.match(audioExtension)?.[0];
  if (!audio || !ext || !validId.test(audio.id) || !/^[0-9a-f]{32}$/.test(audio.md5)) {
    throw new Error('Drive audio unavailable.');
  }
  const { File, Paths } = await import('expo-file-system');
  const target = new File(Paths.cache, `drive-${audio.md5}${ext}`);
  const verified = () => target.exists && target.size === audio.size && target.md5 === audio.md5;
  if (!verified()) {
    await File.downloadFileAsync(`${api}/${audio.id}?alt=media`, target, {
      headers: { Authorization: 'Bearer ' + token },
      idempotent: true,
    });
    if (!verified()) throw new Error('Drive audio changed. Sync before trying again.');
  }
  return target.uri;
}

function bullets(text: string): string[] {
  return text
    .split('\n')
    .filter((line) => line.startsWith('- '))
    .map((line) => line.slice(2).trim())
    .filter(Boolean);
}

function markdown(items: string[]) {
  return items.map((item) => '- ' + item.replace(/\s+/g, ' ').trim() + '\n').join('');
}

// The phone publishes each new recording once. Later desktop changes always win;
// never send a cached note (possibly from a different account) back to Drive.
export async function syncDrive(
  token: string,
  local: Meeting[],
  sendAudio = uploadAudio,
  onSkipped?: () => void,
  inspectAudio = audioIdentity,
): Promise<Meeting[]> {
  async function request(url: string, method = 'GET', body?: string, mime = 'application/json') {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 60_000);
    try {
      const res = await fetch(url, {
        method,
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': mime },
        ...(body !== undefined ? { body } : {}),
        signal: controller.signal,
      }).catch(() => {
        throw new Error('Google Drive connection failed. Retry sync.');
      });
      check(res.status);
      return res;
    } finally {
      clearTimeout(timeout);
    }
  }

  async function list(parent?: string) {
    const where = parent
      ? `'${parent}' in parents`
      : `name='Listener.AI' and mimeType='${folder}' and 'me' in owners`;
    const params = new URLSearchParams({
      q: where + ' and trashed=false',
      fields:
        'nextPageToken,incompleteSearch,files(id,name,mimeType,version,size,md5Checksum,shared,ownedByMe,appProperties)',
      pageSize: '1000',
    });
    const entries = new Map<string, Entry>();
    for (;;) {
      const page: { files: Entry[]; nextPageToken?: string; incompleteSearch?: boolean } = await (
        await request(api + '?' + params)
      ).json();
      if (page.incompleteSearch) throw new Error('Incomplete Google Drive search. Retry sync.');
      for (const f of page.files) {
        if (!validId.test(f.id) || !f.name || /[\\/\0]/.test(f.name)) continue;
        if (entries.has(f.name))
          throw new InvalidNote(
            'Duplicate names in Google Drive. Resolve duplicates before syncing.',
          );
        entries.set(f.name, f);
      }
      if (!page.nextPageToken) return entries;
      params.set('pageToken', page.nextPageToken);
    }
  }

  async function create(name: string, parent?: string): Promise<Entry> {
    const body = JSON.stringify({
      name,
      mimeType: folder,
      parents: parent ? [parent] : undefined,
      appProperties: parent ? { listenerStage: '1' } : undefined,
    });
    const result = await (await request(api + '?fields=id,shared', 'POST', body)).json();
    if (!result.id || !validId.test(result.id)) throw new Error('Drive folder creation failed.');
    return { ...result, name, mimeType: folder };
  }

  async function textFile(f: Entry) {
    if (Number(f.size) > 16 * 1024 * 1024 || f.mimeType.startsWith('application/vnd.google-apps.'))
      throw new InvalidNote('Unsupported Drive note file.');
    return (await request(`${api}/${f.id}?alt=media`)).text();
  }

  async function read(entry: Entry, cached?: Meeting): Promise<Meeting | undefined> {
    const files = await list(entry.id);
    const revision = JSON.stringify(
      [...files.values()].map((f) => [f.name, f.id, f.version]).sort(),
    );
    if (cached?.driveRevision === revision) return cached;
    if (!files.has('meta.json') || !files.has('summary.md') || !files.has('transcript.md')) return;
    async function contents(name: string) {
      const f = files.get(name);
      return f ? textFile(f) : '';
    }
    const metadata = await contents('meta.json');
    let meta;
    try {
      meta = JSON.parse(metadata);
    } catch {
      return;
    }
    // The desktop v2 *layout* uses schemaVersion 1 inside meta.json.
    if (
      meta?.schemaVersion !== 1 ||
      typeof meta.title !== 'string' ||
      typeof meta.transcribedAt !== 'string' ||
      !Number.isFinite(Date.parse(meta.transcribedAt))
    )
      return;
    const [summary, points, actions, raw] = await Promise.all(
      ['summary.md', 'key-points.md', 'action-items.md', 'transcript.md'].map(contents),
    );
    const text = raw.trim();
    const cutoff = resolveTranscriptCutoff(text, meta.transcriptCutoff);
    const mismatch = !!parseTranscriptCutoff(meta.transcriptCutoff) && !cutoff;
    const audio =
      typeof meta.audioFile === 'string'
        ? files.get(meta.audioFile.split(/[\\/]/).pop())
        : undefined;
    const note: Meeting = {
      id: entry.name,
      title: meta.title,
      transcribedAt: meta.transcribedAt,
      summary: summary.trim(),
      keyPoints: bullets(points),
      actionItems: bullets(actions),
      transcript: text.slice(0, cutoff?.offset).trim(),
      transcriptCutoffMismatch: mismatch,
      origin: 'drive',
      driveRevision: revision,
    };
    if (audio && audioExtension.test(audio.name) && Number(audio.size) > 0 && audio.md5Checksum) {
      note.driveAudio = {
        id: audio.id,
        name: audio.name,
        size: Number(audio.size),
        md5: audio.md5Checksum,
      };
    }
    return note;
  }

  async function publish(parent: string, note: Meeting) {
    // Desktop ignores dot folders. An interrupted upload must not look like a
    // complete note, even if desktop sync runs while the phone is uploading.
    const name = '.upload-' + note.id;
    const previous = entries.get(name);
    if (
      previous &&
      (previous.mimeType !== folder ||
        !previous.ownedByMe ||
        previous.appProperties?.listenerStage !== '1')
    )
      throw new Error('Drive cannot verify the previous upload stage.');
    const stage = previous ?? (await create(name, parent));
    if (stage.shared) throw new Error('Cannot publish to a shared folder.');
    async function session(name: string, mimeType: string) {
      const metadata = JSON.stringify({ parents: [stage.id], name, mimeType });
      const init = await request(
        upload + '?uploadType=resumable&fields=id,size,md5Checksum',
        'POST',
        metadata,
      );
      const location = init.headers.get('Location');
      if (!location?.startsWith(upload + '?')) throw new Error('Drive upload could not start.');
      return location;
    }
    const audio = note.id + '.m4a';
    const documents = new Map([
      ['summary.md', note.summary.trim() + '\n'],
      ['transcript.md', note.transcript.trim() + '\n'],
    ]);
    if (note.keyPoints.length) documents.set('key-points.md', markdown(note.keyPoints));
    if (note.actionItems.length) documents.set('action-items.md', markdown(note.actionItems));
    documents.set(
      'meta.json',
      JSON.stringify({
        schemaVersion: 1,
        title: note.title,
        transcribedAt: note.transcribedAt,
        generationId: note.id,
        audioFile: note.audioUri ? '/Listener.AI/mobile/' + audio : undefined,
      }),
    );

    // Retry only an app-created stage. Verify all existing bytes before appending
    // missing files. Never overwrite changed files or trash an ambiguous upload.
    const staged = previous ? await list(stage.id) : new Map<string, Entry>();
    for (const [filename, file] of staged) {
      if (filename === audio && note.audioUri) {
        const expected = await inspectAudio(note.audioUri);
        if (
          expected.size &&
          expected.md5 &&
          expected.size === Number(file.size) &&
          expected.md5 === file.md5Checksum
        )
          continue;
      } else if (documents.has(filename) && (await textFile(file)) === documents.get(filename))
        continue;
      throw new Error('Drive upload changed. Check the staging folder.');
    }
    const expectedIds = new Map([...staged].map(([filename, file]) => [filename, file.id]));
    if (note.audioUri && !staged.has(audio)) {
      const result = await sendAudio(await session(audio, 'audio/mp4'), token, note.audioUri);
      expectedIds.set(audio, result.id);
    }
    for (const [filename, body] of documents) {
      if (staged.has(filename)) continue;
      const mime = filename === 'meta.json' ? 'application/json' : 'text/markdown';
      const result = await (await request(await session(filename, mime), 'PUT', body, mime)).json();
      expectedIds.set(filename, result.id);
    }
    // Recheck after a potentially long upload, before exposing the folder.
    const complete = await list(stage.id);
    if (
      complete.size !== expectedIds.size ||
      [...expectedIds].some(([filename, id]) => {
        const file = complete.get(filename);
        return (
          !file ||
          file.id !== id ||
          (staged.has(filename) && staged.get(filename)?.version !== file.version)
        );
      })
    )
      throw new Error('Drive upload changed. Check the staging folder.');
    const latest = await list(parent);
    const tombstones = latest.get('.listener-tombstones');
    if (
      latest.get(name)?.id !== stage.id ||
      latest.get(name)?.shared ||
      latest.has(note.id) ||
      (tombstones && (await list(tombstones.id)).has(note.id + '.json'))
    ) {
      throw new Error('Drive changed during upload. Retry sync.');
    }
    await request(
      api + '/' + stage.id,
      'PATCH',
      JSON.stringify({ name: note.id, appProperties: { listenerStage: null } }),
    );
    return { ...stage, name: note.id };
  }

  const pending = local.filter(
    (n) => n.origin === 'mobile' && n.transcript.trim() && mobileName.test(n.id),
  );
  const root =
    (await list()).get('Listener.AI') ?? (pending.length ? await create('Listener.AI') : undefined);
  if (!root) return [];
  if (root.shared) throw new Error('Use a private Listener.AI Drive folder.');
  const entries = await list(root.id);
  const graveyard = entries.get('.listener-tombstones');
  const deleted = graveyard ? await list(graveyard.id) : new Map<string, Entry>();
  for (const note of pending) {
    if (deleted.has(note.id + '.json') || entries.has(note.id)) continue;
    entries.set(note.id, await publish(root.id, note));
  }
  const cache = new Map(local.filter((n) => n.origin === 'drive').map((n) => [n.id, n]));
  const result: Meeting[] = [];
  for (const [name, entry] of entries) {
    if (name.startsWith('.') || deleted.has(name + '.json') || entry.mimeType !== folder) continue;
    try {
      const note = await read(entry, cache.get(name));
      if (note) {
        result.push(note);
        continue;
      }
    } catch (error) {
      if (!(error instanceof InvalidNote)) throw error;
    }
    onSkipped?.();
  }
  return result;
}
