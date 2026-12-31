import { useEffect, useRef, useState } from 'react';
import {
  Alert,
  BackHandler,
  FlatList,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  Share,
  StatusBar,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { useAudioPlayer, useAudioPlayerStatus } from 'expo-audio';
import { formatReport, recording, search, type Meeting } from '../../packages/core/index.ts';
import { useRecorder } from './recorder';
import { useKeepAwake } from 'expo-keep-awake';
import {
  checkpoint,
  complete,
  credentials,
  empty,
  fields,
  labels,
  load,
  save,
  store,
} from './storage';
import { analyze, sendNotion, sendSlack } from './providers';
import { access, connect, disconnect, type Account } from './google';
import { syncDrive, downloadDriveAudio } from './drive';

function clock(ms: number) {
  const seconds = Math.floor(ms / 1000);
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map((n) => String(n).padStart(2, '0'))
    .join(':');
}
function Button({
  label,
  onPress,
  disabled = false,
  primary = false,
}: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  primary?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [s.button, primary && s.primary, (disabled || pressed) && s.dim]}
    >
      <Text style={[s.buttonText, primary && s.dark]}>{label}</Text>
    </Pressable>
  );
}
function Awake() {
  useKeepAwake();
  return null;
}
function Playback({ uri }: { uri: string }) {
  const player = useAudioPlayer(uri);
  const status = useAudioPlayerStatus(player);
  const [timeout, setTimeoutReached] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setTimeoutReached(true), 8000);
    return () => clearTimeout(timer);
  }, []);
  if (!status.isLoaded)
    return (
      <Text style={s.muted}>
        {timeout
          ? 'Cannot play this file. It may be damaged or unsupported on this device.'
          : 'Loading audio…'}
      </Text>
    );
  return (
    <View style={s.row}>
      <Button
        label={status.playing ? 'Pause' : 'Play recording'}
        onPress={() => {
          if (status.playing) player.pause();
          else player.play();
        }}
      />
      <Text style={s.muted}>
        {clock(status.currentTime * 1000)} / {clock(status.duration * 1000)}
      </Text>
    </View>
  );
}
function confirmAction(title: string, body: string, action: () => void) {
  Alert.alert(title, body, [
    { text: 'Cancel', style: 'cancel' },
    { text: 'Continue', onPress: action },
  ]);
}
function Library() {
  const [local, setLocal] = useState<Meeting[]>([]);
  const [remote, setRemote] = useState<Meeting[]>([]);
  const [account, setAccount] = useState<Account>();
  const [drive, setDrive] = useState(false);
  const [query, setQuery] = useState('');
  const [note, setNote] = useState<Meeting>();
  const [prefs, setPrefs] = useState(false);
  const [values, setValues] = useState(empty);
  const [busy, setBusy] = useState('');
  const [processing, setProcessing] = useState<string>();
  const [ready, setReady] = useState(false);
  const lock = useRef(false);
  const [failure, setFailure] = useState(false);
  const initialize = () => {
    try {
      setLocal(load());
      setReady(true);
      setFailure(false);
    } catch {
      setFailure(true);
    }
  };
  useEffect(initialize, []);
  function persist(n: Meeting) {
    save(n);
    setLocal((prev) => [n, ...prev.filter((m) => m.id !== n.id)]);
    setNote(n);
  }
  const rec = useRecorder(
    (uri, ms, createdAt) => {
      persist(recording(uri, ms, createdAt));
      setQuery('');
    },
    (message) => Alert.alert('Recorder', message),
  );
  const blocked = !!busy || rec.busy || rec.recording;
  function back() {
    if (prefs) {
      setPrefs(false);
      setValues(empty);
    } else setNote(undefined);
  }
  useEffect(() => {
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      if (blocked) return true;
      if (!prefs && !note) return false;
      back();
      return true;
    });
    return () => subscription.remove();
  }, [blocked, prefs, note]);
  async function run(label: string, work: () => Promise<void>) {
    if (lock.current || blocked) return;
    lock.current = true;
    setBusy(label);
    try {
      await work();
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      Alert.alert(
        label,
        /^(Google Drive|Drive |Gemini |The recording|No intelligible|Enter |This (build|report)|Notion |Slack |Reconnect |Duplicate names|Use a private|Incomplete Google|Invalid Drive)/.test(
          message,
        ) && !message.includes('https:')
          ? message
          : 'Could not finish. Check your connection and settings, then retry.',
      );
    } finally {
      lock.current = false;
      setBusy('');
    }
  }
  async function processNote(original: Meeting) {
    if (processing || lock.current) return;
    setProcessing(original.id);
    try {
      const result = await analyze(
        original,
        (await credentials()).gemini,
        undefined,
        checkpoint(original.id),
      );
      complete(result);
      setLocal((prev) => prev.map((n) => (n.id === result.id ? result : n)));
      setNote((n) => (n?.origin === 'mobile' && n.id === result.id ? result : n));
    } catch (error) {
      const reason = error instanceof Error ? error.message : '';
      Alert.alert(
        'Transcription stopped',
        /^(Gemini |No intelligible|Enter |The recording|Could not upload)/.test(reason)
          ? reason
          : 'Retry from the saved recording.',
      );
    } finally {
      setProcessing(undefined);
    }
  }
  function settings() {
    void run('Opening settings', async () => {
      setValues(await credentials());
      setPrefs(true);
    });
  }
  function sync(upload?: Meeting) {
    void run('Syncing Google Drive', async () => {
      const user = account ?? (await connect());
      if (!user) return;
      setAccount(user);
      let skipped = 0;
      const list = await syncDrive(
        await access(user),
        upload ? [...remote, upload] : remote,
        undefined,
        () => {
          skipped++;
        },
      );
      const synced = new Set(list.map((n) => n.id));
      const linked = local.filter((n) => !n.published && synced.has(n.id));
      for (const n of linked) save({ ...n, published: true });
      setLocal((prev) => prev.map((n) => (synced.has(n.id) ? { ...n, published: true } : n)));
      setNote((n) => (n?.origin === 'mobile' && synced.has(n.id) ? { ...n, published: true } : n));
      if (skipped) Alert.alert('Drive', skipped + ' unreadable meetings were skipped.');
      setRemote(list);
      if (upload) {
        Alert.alert(
          list.some((n) => n.id === upload.id) ? 'Meeting available in Drive' : 'Upload skipped',
          'Existing meetings and deletion records are preserved.',
        );
      }
    });
  }
  function report(n: Meeting, destination: 'Notion' | 'Slack') {
    confirmAction(
      'Send to ' + destination + '?',
      'Send the title and report to the ' + destination + ' destination configured in Settings.',
      () =>
        void run('Sending to ' + destination, async () => {
          const keys = await credentials();
          if (destination === 'Slack') await sendSlack(n, keys.slack);
          else await sendNotion(n, keys.notion, keys.database);
          Alert.alert('Sent to ' + destination);
        }),
    );
  }
  const items = search(drive ? remote : local, query);
  const content = prefs ? (
    <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={s.body}>
      <Text style={s.heading} accessibilityRole="header">
        Settings
      </Text>
      <Text style={s.muted}>
        Stored securely on this device. Leave a field empty to remove its value.
      </Text>
      {fields.map((field) => (
        <View key={field} style={s.stack}>
          <Text style={s.text}>{labels[field]}</Text>
          <TextInput
            accessibilityLabel={labels[field]}
            secureTextEntry={field !== 'database'}
            autoCapitalize="none"
            autoCorrect={false}
            editable={!busy}
            style={s.input}
            value={values[field]}
            onChangeText={(text) => setValues((v) => ({ ...v, [field]: text }))}
          />
        </View>
      ))}
      <Button
        disabled={blocked}
        primary
        label="Save settings"
        onPress={() =>
          void run('Saving settings', async () => {
            await store(values);
            back();
          })
        }
      />
    </ScrollView>
  ) : note ? (
    <ScrollView contentContainerStyle={s.body}>
      <Text style={s.muted}>{new Date(note.transcribedAt).toLocaleString()}</Text>
      <Text accessibilityRole="header" style={s.heading}>
        {note.title}
      </Text>
      {note.origin === 'mobile' && !note.durationMs ? (
        <Text style={s.warning}>
          Incomplete recording. The original file has been kept. Check playback before using it.
        </Text>
      ) : null}
      {note.published ? (
        <Text style={s.muted}>
          This is the original recording. Sync and open the Google Drive copy to share the latest
          report.
        </Text>
      ) : null}
      {note.audioUri ? (
        <Playback uri={note.audioUri} />
      ) : note.driveAudio && account ? (
        <Button
          disabled={blocked}
          label="Download for playback"
          onPress={() =>
            void run('Downloading audio', async () => {
              setNote({ ...note, audioUri: await downloadDriveAudio(await access(account), note) });
            })
          }
        />
      ) : null}
      {note.origin === 'mobile' && !note.transcript && !!note.durationMs ? (
        <Button
          disabled={blocked || !!processing}
          primary
          label={processing === note.id ? 'Transcribing…' : 'Transcribe and summarize'}
          onPress={() =>
            confirmAction(
              'Use Gemini?',
              'This sends the recording to Google using your Gemini API key. API charges may apply.',
              () => void processNote(note),
            )
          }
        />
      ) : null}
      {note.transcriptCutoffMismatch ? (
        <Text style={s.warning}>
          The report cutoff no longer matches this transcript. Reset it on desktop to share.
        </Text>
      ) : null}
      {note.summary ? (
        <>
          <Text style={s.sub} accessibilityRole="header">
            Summary
          </Text>
          <Text selectable style={s.text}>
            {note.summary}
          </Text>
        </>
      ) : null}
      {(
        [
          ['Key points', note.keyPoints],
          ['Action items', note.actionItems],
        ] as const
      ).map(([title, lines]) =>
        lines.length ? (
          <View key={title} style={s.stack}>
            <Text style={s.sub} accessibilityRole="header">
              {title}
            </Text>
            {lines.map((line, index) => (
              <Text selectable style={s.text} key={index}>
                • {line}
              </Text>
            ))}
          </View>
        ) : null,
      )}
      {note.summary && !note.published && !note.transcriptCutoffMismatch ? (
        <View style={s.row}>
          <Button
            disabled={blocked}
            label="Share report"
            onPress={() =>
              void run('Sharing report', async () => {
                await Share.share({ message: formatReport(note) });
              })
            }
          />
          <Button disabled={blocked} label="Notion" onPress={() => report(note, 'Notion')} />
          <Button disabled={blocked} label="Slack" onPress={() => report(note, 'Slack')} />
        </View>
      ) : null}
      {note.origin === 'mobile' && !note.published && note.transcript ? (
        <Button
          disabled={blocked}
          label={account ? 'Upload to Drive' : 'Connect Google Drive'}
          onPress={() =>
            account
              ? confirmAction(
                  'Upload this meeting?',
                  'Send the audio, transcript and report to ' +
                    account.email +
                    ' in Google Drive. Existing copies will be kept.',
                  () => sync(note),
                )
              : sync()
          }
        />
      ) : null}
      {note.transcript ? (
        <>
          <Text style={s.sub} accessibilityRole="header">
            Transcript
          </Text>
          <Text selectable style={s.text}>
            {note.transcript}
          </Text>
        </>
      ) : null}
    </ScrollView>
  ) : rec.recording || rec.busy ? (
    <View style={s.center}>
      <Text style={s.warning} accessibilityLiveRegion="polite">
        {rec.paused ? 'Interrupted' : rec.busy ? 'Please wait' : 'Recording'}
      </Text>
      <Text style={s.timer}>{clock(rec.durationMs)}</Text>
      <Button primary label="Stop and save" disabled={rec.busy} onPress={rec.stop} />
    </View>
  ) : (
    <>
      <View style={s.stack}>
        <Text accessibilityRole="header" style={s.heading}>
          Meetings
        </Text>
        <View style={s.row}>
          {['On device', 'Google Drive'].map((name, i) => (
            <Pressable
              key={name}
              accessibilityRole="tab"
              accessibilityState={{ selected: drive === !!i }}
              disabled={blocked}
              onPress={() => {
                setDrive(!!i);
                setQuery('');
              }}
              style={s.tab}
            >
              <Text style={drive === !!i ? s.accent : s.muted}>{name}</Text>
            </Pressable>
          ))}
        </View>
        {drive ? (
          <>
            <Text style={s.muted}>
              {account?.email ?? 'Drive requires Google app registration for this build.'}
            </Text>
            <View style={s.row}>
              <Button
                disabled={blocked}
                label={account ? 'Sync now' : 'Connect Google Drive'}
                onPress={() => sync()}
              />
              {account ? (
                <Button
                  label="Sign out"
                  disabled={blocked}
                  onPress={() =>
                    void run('Signing out', async () => {
                      await disconnect();
                      setAccount(undefined);
                      setRemote([]);
                      setQuery('');
                    })
                  }
                />
              ) : null}
            </View>
          </>
        ) : null}
        <TextInput
          style={s.input}
          accessibilityLabel="Search meetings"
          placeholder="Search meetings and transcripts"
          placeholderTextColor="#a4b0bc"
          value={query}
          onChangeText={setQuery}
          clearButtonMode="while-editing"
        />
      </View>
      <FlatList
        data={items}
        keyExtractor={(item) => item.id}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={s.list}
        ListEmptyComponent={
          <Text style={s.muted}>
            {query
              ? 'No matching meetings.'
              : drive
                ? account
                  ? 'No synced meetings.'
                  : ''
                : 'Your recordings will appear here.'}
          </Text>
        }
        renderItem={({ item }) => (
          <Pressable
            accessibilityRole="button"
            disabled={blocked}
            style={({ pressed }) => [s.card, pressed && s.dim]}
            onPress={() => setNote(item)}
          >
            <Text style={s.muted}>
              {new Date(item.transcribedAt).toLocaleString()}{' '}
              {item.durationMs ? ' · ' + clock(item.durationMs) : ''}
            </Text>
            <Text style={s.sub} numberOfLines={2}>
              {item.title}
            </Text>
            <Text style={s.muted} numberOfLines={2}>
              {item.summary || 'Audio only'}
            </Text>
          </Pressable>
        )}
      />
      {!drive ? (
        <Button primary disabled={blocked || !ready} label="Start recording" onPress={rec.start} />
      ) : null}
    </>
  );
  return (
    <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={s.page}>
      <View style={s.top}>
        {prefs || note ? (
          <Button label={prefs ? 'Cancel' : 'Back'} disabled={blocked} onPress={back} />
        ) : (
          <Text style={s.brand}>Listener.AI</Text>
        )}
        {!prefs && !rec.recording ? (
          <Button label="Settings" disabled={blocked} onPress={settings} />
        ) : null}
      </View>
      {processing ? (
        <>
          <Awake />
          <Text accessibilityLiveRegion="polite" style={s.accent}>
            Processing a meeting… Keep the app open.
          </Text>
        </>
      ) : null}
      {busy ? (
        <Text accessibilityLiveRegion="polite" style={s.accent}>
          {busy}…
        </Text>
      ) : null}
      {failure ? <Button label="Retry loading recordings" onPress={initialize} /> : content}
    </KeyboardAvoidingView>
  );
}
export default function App() {
  return (
    <SafeAreaProvider>
      <StatusBar barStyle="light-content" />
      <SafeAreaView style={s.safe}>
        <Library />
      </SafeAreaView>
    </SafeAreaProvider>
  );
}
const s = StyleSheet.create({
  safe: { flex: 1, backgroundColor: '#101922' },
  page: {
    flex: 1,
    width: '100%',
    maxWidth: 760,
    alignSelf: 'center',
    paddingHorizontal: 20,
    paddingBottom: 14,
    gap: 12,
  },
  top: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    gap: 8,
    paddingTop: 8,
  },
  body: { gap: 18, paddingBottom: 36 },
  list: { gap: 12, paddingVertical: 12 },
  stack: { gap: 8 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10, flexWrap: 'wrap' },
  center: { flex: 1, justifyContent: 'center', alignItems: 'center', gap: 28 },
  brand: { fontWeight: '800', fontSize: 19, color: '#89e3cc', letterSpacing: -0.6 },
  heading: { fontSize: 32, fontWeight: '700', letterSpacing: -1, color: '#fafafa' },
  text: { color: '#eff4fa', fontSize: 17, lineHeight: 26 },
  muted: { color: '#b2bfcd', fontSize: 15, lineHeight: 22 },
  warning: { fontSize: 18, color: '#ffc19c' },
  timer: { fontVariant: ['tabular-nums'], fontSize: 44, fontWeight: '600', color: 'white' },
  sub: { fontSize: 20, fontWeight: '600', color: '#fff' },
  accent: { color: '#89e3cc', fontSize: 16, fontWeight: '700' },
  input: {
    backgroundColor: '#1e2b39',
    borderRadius: 14,
    padding: 14,
    minHeight: 52,
    color: 'white',
    fontSize: 16,
  },
  card: { backgroundColor: '#1a2734', borderRadius: 18, padding: 18, gap: 8 },
  tab: { minHeight: 48, justifyContent: 'center', paddingRight: 16 },
  button: {
    borderRadius: 16,
    backgroundColor: '#273947',
    paddingHorizontal: 16,
    paddingVertical: 14,
    minHeight: 48,
    justifyContent: 'center',
    alignItems: 'center',
  },
  buttonText: { fontSize: 16, color: '#f1f6fb', fontWeight: '600' },
  primary: { backgroundColor: '#89e3cc' },
  dark: { color: '#102132', fontWeight: '800' },
  dim: { opacity: 0.55 },
});
