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
  useWindowDimensions,
  type TextInputProps,
  Text,
  TextInput,
  View,
} from 'react-native';
import { colors, hasRoomForRecorder, styles as s } from './design';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { useAudioPlayer, useAudioPlayerStatus } from 'expo-audio';
import { formatReport, recording, search, type Meeting } from '../../packages/core/index.ts';
import { useRecorder } from './recorder';
import { getStringAsync } from 'expo-clipboard';
import { InvalidSetting, parseSettings } from './importSettings';
import { applyDraft, importDraft } from './importDraft';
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
function Field({ search = false, ...props }: TextInputProps & { search?: boolean }) {
  const [focused, setFocused] = useState(false);
  return (
    <View style={[s.field, search && s.search, focused && s.fieldFocused]}>
      <TextInput
        {...props}
        underlineColorAndroid="transparent"
        placeholderTextColor={colors.muted}
        selectionColor={colors.save}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        style={[s.input, search && s.searchInput]}
      />
    </View>
  );
}

function Button({
  label,
  onPress,
  disabled = false,
  variant = 'secondary',
}: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  variant?: 'secondary' | 'quiet' | 'save' | 'record' | 'stop' | 'transcribe';
}) {
  const [focused, setFocused] = useState(false);
  const filled = variant !== 'secondary' && variant !== 'quiet';
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      style={({ pressed }) => [
        s.button,
        s[variant],
        !disabled && variant === 'record' && s.recordDecoration,
        !disabled && variant === 'stop' && s.stopDecoration,
        disabled && variant !== 'quiet' && s.disabled,
        pressed && s.pressed,
        focused && s.focused,
      ]}
    >
      <Text style={[s.buttonText, filled && s.inverse, disabled && s.disabledText]}>{label}</Text>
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
  const { width, height, fontScale } = useWindowDimensions();
  const wide = hasRoomForRecorder(width, height, fontScale);
  const balanceHeader = width / fontScale >= 350;
  const [focusTarget, setFocusTarget] = useState<string>();
  const [local, setLocal] = useState<Meeting[]>([]);
  const [remote, setRemote] = useState<Meeting[]>([]);
  const [account, setAccount] = useState<Account>();
  const [drive, setDrive] = useState(false);
  const [query, setQuery] = useState('');
  const [note, setNote] = useState<Meeting>();
  const [prefs, setPrefs] = useState(false);
  const [draft, setDraft] = useState<ReturnType<typeof importDraft>>();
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
    if (draft) {
      setFocusTarget(undefined);
      setDraft(undefined);
    } else if (prefs) {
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
  }, [blocked, prefs, note, draft]);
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
  const recordControl = (
    <View style={[s.recorder, wide && s.sidebar]}>
      {wide && ready && (
        <View style={s.status}>
          <View style={[s.dot, s.idleDot]} />
          <Text style={s.muted}>Ready to record</Text>
        </View>
      )}
      <Button
        variant="record"
        disabled={blocked || !ready}
        label="Start recording"
        onPress={rec.start}
      />
    </View>
  );
  const content = draft ? (
    <ScrollView style={s.sheet} contentContainerStyle={s.body}>
      <Text style={s.heading} accessibilityRole="header">
        Review imported settings
      </Text>
      <Text style={s.muted}>
        Choose what to fill in. Existing values are unchecked. Save in Settings to keep the changes.
        Clear the clipboard on both devices after importing.
      </Text>
      {draft.available.map((field) => {
        const checked = draft.selected.includes(field);
        const status = values[field] ? 'Replace existing value' : 'New value';
        return (
          <Pressable
            key={field}
            accessibilityRole="checkbox"
            accessibilityState={{ checked }}
            accessibilityLabel={labels[field] + ', ' + status}
            onPress={() =>
              setDraft({
                ...draft,
                selected: checked
                  ? draft.selected.filter((f) => f !== field)
                  : [...draft.selected, field],
              })
            }
            onFocus={() => setFocusTarget(field)}
            onBlur={() => setFocusTarget(undefined)}
            style={({ pressed }) => [
              s.item,
              checked && s.itemPressed,
              pressed && s.pressed,
              focusTarget === field && s.focused,
            ]}
          >
            <View style={s.itemContent}>
              <Text style={s.label}>{labels[field]}</Text>
              <Text style={s.muted}>•••••••• · {status}</Text>
            </View>
            <Text style={checked ? s.accent : s.muted}>{checked ? 'Selected' : 'Select'}</Text>
          </Pressable>
        );
      })}
      <Button
        label="Apply selected"
        variant="save"
        disabled={!draft.selected.length}
        onPress={() => {
          setFocusTarget(undefined);
          setValues(applyDraft(values, draft));
          setDraft(undefined);
        }}
      />
    </ScrollView>
  ) : prefs ? (
    <ScrollView style={s.sheet} keyboardShouldPersistTaps="handled" contentContainerStyle={s.body}>
      <Text style={s.heading} accessibilityRole="header">
        Settings
      </Text>
      <Text style={s.muted}>
        Stored securely on this device. Leave a field empty to remove its value.
      </Text>
      <Button
        label="Import from clipboard"
        disabled={blocked}
        onPress={() =>
          void run('Reading clipboard', async () => {
            try {
              const incoming = parseSettings(await getStringAsync());
              setDraft(importDraft(values, incoming));
            } catch (error) {
              Alert.alert(
                'Could not import settings',
                error instanceof InvalidSetting
                  ? 'Check the format of ' + labels[error.field] + ' and try again.'
                  : 'Copy settings from Listener.AI on desktop, a single supported value, or KEY=value lines. Check for missing, duplicate or unsupported fields.',
              );
            }
          })
        }
      />
      {fields.map((field) => (
        <View key={field} style={s.stack}>
          <Text style={s.label}>{labels[field]}</Text>
          <Field
            accessibilityLabel={labels[field]}
            secureTextEntry={field !== 'database'}
            autoCapitalize="none"
            autoCorrect={false}
            editable={!busy}
            value={values[field]}
            onChangeText={(text) => setValues((v) => ({ ...v, [field]: text }))}
          />
        </View>
      ))}
      <Button
        disabled={blocked}
        variant="save"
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
    <ScrollView style={[s.sheet, s.report]} contentContainerStyle={s.body}>
      <View style={s.reportHeader}>
        <Text style={s.meta}>{new Date(note.transcribedAt).toLocaleString()}</Text>
        <Text accessibilityRole="header" style={s.heading}>
          {note.title}
        </Text>
      </View>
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
          variant="transcribe"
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
    <ScrollView contentContainerStyle={s.center}>
      <View style={s.activeRecorder}>
        <View style={s.status}>
          <View style={[s.dot, rec.recording && !rec.paused ? s.activeDot : s.idleDot]} />
          <Text style={s.liveText} accessibilityLiveRegion="polite">
            {rec.paused ? 'Interrupted' : rec.busy ? 'Please wait' : 'Recording'}
          </Text>
        </View>
        <Text style={s.timer}>{clock(rec.durationMs)}</Text>
        <Button variant="stop" label="Stop and save" disabled={rec.busy} onPress={rec.stop} />
      </View>
    </ScrollView>
  ) : (
    <View style={[s.layout, wide && !drive && s.columns]}>
      {wide && !drive && recordControl}
      <FlatList
        style={s.library}
        data={items}
        keyExtractor={(item) => item.id}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={s.list}
        ListHeaderComponent={
          <View style={s.listHeader}>
            <Text accessibilityRole="header" style={s.heading}>
              Meetings
            </Text>
            <View style={s.tabs}>
              {['On device', 'Google Drive'].map((name, i) => (
                <Pressable
                  key={name}
                  accessibilityRole="tab"
                  accessibilityState={{ selected: drive === !!i, disabled: blocked }}
                  disabled={blocked}
                  onPress={() => {
                    setDrive(!!i);
                    setQuery('');
                  }}
                  onFocus={() => setFocusTarget(name)}
                  onBlur={() => setFocusTarget(undefined)}
                  style={({ pressed }) => [
                    s.tab,
                    drive === !!i && s.selected,
                    pressed && s.pressed,
                    focusTarget === name && s.focused,
                  ]}
                >
                  <Text style={[s.tabText, drive === !!i && s.selectedText]}>{name}</Text>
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
            <Field
              search
              accessibilityLabel="Search meetings"
              placeholder="Search meetings and transcripts"
              value={query}
              onChangeText={setQuery}
              clearButtonMode="while-editing"
            />
          </View>
        }
        ListEmptyComponent={
          <Text style={s.empty}>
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
            onFocus={() => setFocusTarget(item.id)}
            onBlur={() => setFocusTarget(undefined)}
            style={({ pressed }) => [
              s.item,
              pressed && s.itemPressed,
              focusTarget === item.id && s.focused,
            ]}
            onPress={() => {
              setFocusTarget(undefined);
              setNote(item);
            }}
          >
            <View
              style={[
                s.dot,
                item.transcript.length > 0 && s.completeDot,
                item.origin === 'mobile' && processing === item.id && s.busyDot,
              ]}
            />
            <View style={s.itemContent}>
              <Text style={s.itemTitle} numberOfLines={2}>
                {item.title}
              </Text>
              <Text style={s.meta}>
                {new Date(item.transcribedAt).toLocaleString()}{' '}
                {item.durationMs ? ' · ' + clock(item.durationMs) : ''}
              </Text>
              <Text style={s.muted} numberOfLines={2}>
                {item.origin === 'mobile' && processing === item.id
                  ? 'Transcribing…'
                  : item.summary || 'Audio only'}
              </Text>
            </View>
            <Text
              accessible={false}
              accessibilityElementsHidden
              importantForAccessibility="no"
              style={s.chevron}
            >
              ›
            </Text>
          </Pressable>
        )}
      />
      {!wide && !drive && recordControl}
    </View>
  );
  return (
    <KeyboardAvoidingView
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      style={[s.page, wide && s.widePage]}
    >
      <View style={s.top}>
        {!prefs && !note && balanceHeader && <View style={s.balanced} />}
        {prefs || note ? (
          <Button
            variant="quiet"
            label={prefs ? 'Cancel' : 'Back'}
            disabled={blocked}
            onPress={back}
          />
        ) : (
          <Text style={s.brand}>Listener.AI</Text>
        )}
        {!prefs && (
          <View style={balanceHeader && s.balanced}>
            {!rec.recording && (
              <Button variant="quiet" label="Settings" disabled={blocked} onPress={settings} />
            )}
          </View>
        )}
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
      <StatusBar barStyle="dark-content" />
      <SafeAreaView style={s.safe}>
        <Library />
      </SafeAreaView>
    </SafeAreaProvider>
  );
}
