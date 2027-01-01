import {
  finishRecordingWithHints,
  parseRecordingLiveHints,
  recordingHintsBelongToAudio,
} from './recordingLiveHints';
import * as fs from 'fs';
import * as path from 'path';
import {
  BrowserWindow,
  Menu,
  app,
  clipboard,
  desktopCapturer,
  dialog,
  globalShortcut,
  ipcMain,
  session,
  shell,
  systemPreferences,
} from 'electron';
import {
  type AgentChatMessage,
  type AgentRunResult,
  type AgentScope,
  AgentService,
  type ConfigProposal,
} from './agentService';
import { isSupportedAudioExtension, isTranscriptionTempFile } from './audioFormats';
import {
  type AppConfig,
  type ChatGPTStatusPayload,
  ConfigService,
  chatGPTBindingChanged,
} from './configService';
import { CHATGPT_NOT_SIGNED_IN_MESSAGE, ChatGPTBindingError } from './chatgptBinding';
import { ChatGPTAuthError, getChatGPTAuth, isExpectedSignInOutcome } from './chatgptAuth';
import { CHATGPT_MANAGE_USAGE_URL, ChatGPTInferenceError } from './chatgptResponses';
import { getDataPath } from './dataPath';
import { maybeAutoSync, refreshGoogleSyncTimer, restoreRecordingAudio } from './ipc/googleDrive';
import { registerAllIpc } from './ipc/register';
import { pathKeys, transcriptionJobs } from './transcriptionJobs';
import {
  isManagedAudioPathLexical,
  listAudioStorageItems,
  recordingsDirFor,
  resolveNoteAudioPath,
} from './services/localAudioStorage';
import { unlinkedNotes } from './meetingList';
import { DisplayDetectorService } from './displayDetectorService';
import { GeminiService, TranscriptionError, type TranscriptionErrorPayload } from './geminiService';
import {
  LiveChunkedCaptionsUnavailableError,
  LiveSessionEndedError,
  LiveSessionService,
} from './liveSessionService';
import type { LiveSttProviderConfig } from './liveSttProvider';
import { MeetingDetectorService } from './meetingDetectorService';
import { MenuBarManager } from './menuBarManager';
import { NotionService } from './notionService';
import {
  autoMigrateLegacyOnStartup,
  gcLegacyBackups,
  listTranscriptions,
  getTranscriptionsDir,
  type LiveNote,
  readTranscription,
  repairMissingAudioFiles,
  repairRenamedRecordingSidecars,
} from './outputService';
import { recoverInterruptedRegenerations } from './regenerateTranscription';
import { ALL_FIELDS, type SearchField, searchTranscriptions } from './searchService';
import { initMainSentry, reportError, setSentryEnabled } from './sentry';
import { autoUpdaterService } from './services/autoUpdaterService';
import { FFmpegManager } from './services/ffmpegManager';
import { FileHandlerService } from './services/fileHandlerService';
import { metadataService } from './services/metadataService';
import { notificationService } from './services/notificationService';
import { fetchAllReleases, fetchReleaseNotes } from './services/releaseNotesService';
import {
  currentMonthString,
  monthRange,
  summarizeUsage,
  type UsageSummaryResult,
} from './services/usageTracker';
import { reportCustomFields } from './transcriptCutoff';
import {
  createOpenAiRealtimeClientConfig,
  type OpenAiRealtimeBearer,
} from './openAiRealtimeClient';
import { SYSTEM_AUDIO_FORMAT, SystemAudioService } from './services/systemAudioService';
import { SimpleAudioRecorder } from './simpleAudioRecorder';
import { CaptureHostWindow, defaultCapturePagePath } from './captureHost';
import { RecordingController } from './recordingController';
import { LiveCaptureRouter, LiveCaptureUnavailableError } from './liveCaptureRouter';
import type { CaptureHostEvent, CaptureHostLiveEvent, RecordingStopReason } from './recordingState';
import { startAudioTranscription } from './ipc/transcription';
import type { IpcContext } from './ipc/types';
import { autoModeSkipMessage } from './aiProvider';
import { SLACK_WEBHOOK_PREFIX, SlackService, isLikelySlackWebhookUrl } from './slackService';

type AppLogLevel = 'debug' | 'log' | 'info' | 'warn' | 'error';

type RendererLogPayload = {
  level?: AppLogLevel;
  timestamp?: string;
  url?: string;
  args?: unknown[];
};

const APP_LOG_LEVELS = new Set<AppLogLevel>(['debug', 'log', 'info', 'warn', 'error']);
const SENSITIVE_LOG_KEY_RE =
  /(authorization|api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|client[-_]?secret|secret|webhook)/i;
const originalConsole = {
  debug: console.debug.bind(console),
  log: console.log.bind(console),
  info: console.info.bind(console),
  warn: console.warn.bind(console),
  error: console.error.bind(console),
} satisfies Record<AppLogLevel, (...args: unknown[]) => void>;
let appLogDirReady = false;

// Enable macOS system-audio loopback capture so getDisplayMedia({audio: 'loopback'})
// can pull Zoom/Meet participant audio alongside the mic.
//   MacSckSystemAudioLoopbackCapture  -- ScreenCaptureKit path, macOS 13-14
//   MacCatapSystemAudioLoopbackCapture -- Core Audio Tap path, macOS 14.4+ (preferred on 15+)
// Enabling both lets Chromium pick whichever implementation the kernel supports.
// Must run before app.whenReady() so Chromium sees the flags at browser init.
if (process.platform === 'darwin') {
  app.commandLine.appendSwitch(
    'enable-features',
    'MacSckSystemAudioLoopbackCapture,MacCatapSystemAudioLoopbackCapture',
  );
}

// Global flag to track if app is quitting
declare global {
  var isQuitting: boolean | undefined;
}
global.isQuitting = false;

app.setPath('userData', getDataPath());

function redactLogString(value: string): string {
  return value
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/g, 'Bearer [REDACTED]')
    .replace(/sk-[A-Za-z0-9_-]{20,}/g, 'sk-[REDACTED]');
}

function sanitizeLogValue(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'string') return redactLogString(value);
  if (typeof value === 'number' || typeof value === 'boolean' || value == null) return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'function') return `[Function ${value.name || 'anonymous'}]`;
  if (typeof value !== 'object') return String(value);

  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactLogString(value.message),
      stack: value.stack ? redactLogString(value.stack) : undefined,
    };
  }

  if (seen.has(value)) return '[Circular]';
  if (depth >= 4) return '[MaxDepth]';
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeLogValue(item, depth + 1, seen));
  }

  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    out[key] = SENSITIVE_LOG_KEY_RE.test(key)
      ? '[REDACTED]'
      : sanitizeLogValue(item, depth + 1, seen);
  }
  return out;
}

function formatLogArg(value: unknown): string {
  const sanitized = sanitizeLogValue(value);
  if (typeof sanitized === 'string') return sanitized;
  try {
    return JSON.stringify(sanitized);
  } catch {
    return String(sanitized);
  }
}

function appendAppLogLine(line: string): void {
  try {
    const logDir = path.join(app.getPath('userData'), 'logs');
    if (!appLogDirReady) {
      fs.mkdirSync(logDir, { recursive: true });
      appLogDirReady = true;
    }
    fs.appendFileSync(path.join(logDir, 'app.log'), `${line}\n`);
  } catch (error) {
    originalConsole.warn('Failed to append app log:', error);
  }
}

function formatAppLogLine(
  scope: 'main' | 'renderer',
  level: AppLogLevel,
  args: unknown[],
  timestamp = new Date().toISOString(),
): string {
  return `[${timestamp}] [${scope}:${level}] ${args.map(formatLogArg).join(' ')}`;
}

function installMainConsoleLogger(): void {
  for (const level of APP_LOG_LEVELS) {
    console[level] = (...args: unknown[]) => {
      originalConsole[level](...args);
      appendAppLogLine(formatAppLogLine('main', level, args));
    };
  }
}

function handleRendererLog(payload: RendererLogPayload): void {
  const level = payload.level && APP_LOG_LEVELS.has(payload.level) ? payload.level : 'log';
  const args = Array.isArray(payload.args) ? payload.args : [];
  const prefixArgs = payload.url ? [`url=${payload.url}`, ...args] : args;
  const timestamp = payload.timestamp || new Date().toISOString();
  const line = formatAppLogLine('renderer', level, prefixArgs, timestamp);
  appendAppLogLine(line);
  originalConsole[level](line);
}

installMainConsoleLogger();
ipcMain.on('renderer-log', (_event, payload: RendererLogPayload) => {
  handleRendererLog(payload);
});

// Explicit test opt-in: isolated GUI checks must not take the user's desktop.
const backgroundTestMode =
  process.env.NODE_ENV === 'test' && process.env.LISTENER_BACKGROUND_TEST === '1';
notificationService.setSuppressed(backgroundTestMode);
let mainWindow: BrowserWindow | null = null;
const audioRecorder = new SimpleAudioRecorder();
const systemAudioService = new SystemAudioService();
const configService = new ConfigService();

// Error tracking. Init as early as possible (userData path is already set at
// L104) so native crashes and uncaught exceptions in main are captured. The
// SDK's default integrations arm the uncaught-exception / unhandled-rejection
// nets and native minidumps for free; `crashReportingEnabled` is opt-out
// (default ON). No-op without a DSN or in tests. Renderer errors forward here.
initMainSentry({
  enabled: configService.getCrashReportingEnabled(),
  release: `listener-ai@${app.getVersion()}`,
  environment: app.isPackaged ? 'production' : 'development',
});

const ffmpegManager = new FFmpegManager();
const menuBarManager = new MenuBarManager();
const fileHandlerService = new FileHandlerService();
const meetingDetector = new MeetingDetectorService();
const displayDetector = new DisplayDetectorService();
let meetingAutoStartedRecording = false;
let geminiService: GeminiService | null = null;
// Live-hint fence for the text route: bumped whenever the text service is
// rebuilt (provider, account, model or credentials). A hint result started
// under an older epoch is discarded, so nothing from the former route leaks.
let textRouteEpoch = 0;
let onTextRouteChanged: (() => void) | null = null;
function textRouteReplaced(): void {
  textRouteEpoch += 1;
  onTextRouteChanged?.();
}
let notionService: NotionService | null = null;
let slackService: SlackService | null = null;
let agentService: AgentService | null = null;

// High-frequency IPC handlers (per-chunk audio streaming) throttle their Sentry
// reports: a stuck stream emitting a chunk every ~100ms-1s would otherwise flood
// the crash-reporting backend. `reportError`'s throttleMs collapses repeats of
// the same operation to one report per window (leading-edge), so a fresh failure
// episode is still visible without the flood.
const CHUNK_ERROR_REPORT_THROTTLE_MS = 5 * 60_000;

function serializeTranscriptionError(error: unknown): TranscriptionErrorPayload {
  if (error instanceof TranscriptionError) return error.toPayload();
  const rawMessage = error instanceof Error ? error.message : String(error);
  return { userMessage: `Failed to transcribe audio: ${rawMessage}`, rawMessage };
}

function formatAiCredentialsError(): string {
  if (configService.getAiProvider() !== 'chatgpt') return 'Gemini API key not configured.';
  const status = configService.getChatGPTStatus();
  if (status.connected && status.planState === 'incomplete') {
    return 'ChatGPT plan sign-in did not finish. Sign in with ChatGPT again, or switch to Gemini.';
  }
  return status.connected && !status.planEnabled
    ? 'ChatGPT plan usage was not granted. Sign in with ChatGPT again and allow plan usage, or switch to Gemini.'
    : CHATGPT_NOT_SIGNED_IN_MESSAGE;
}

function getAgentService(): AgentService | null {
  syncChatGPTStatusForNewWork();
  if (agentService) return agentService;
  if (!configService.hasAiAuth()) return null;
  agentService = new AgentService({
    provider: configService.getAiProvider(),
    apiKey: configService.getGeminiApiKey(),
    // The agent binds its ChatGPT profile on first use; a profile switch
    // drops this instance (refreshChatGPTStatus) so new chats rebind.
    chatgptModel: configService.getChatGPTModel(),
    dataPath: app.getPath('userData'),
    configService,
  });
  return agentService;
}

// Refresh the cached ChatGPT sign-in status the synchronous credential gates
// read, and rebuild the AI services when it changed so NEW work binds to the
// current profile and grant. In-flight jobs keep the binding they started with.
async function refreshChatGPTStatus(): Promise<void> {
  let next: ChatGPTStatusPayload;
  try {
    next = await getChatGPTAuth().getStatus();
  } catch (error) {
    console.error('ChatGPT status refresh failed:', error instanceof Error ? error.message : error);
    reportError(error, { operation: 'chatgpt.status', severity: 'warning' });
    next = { connected: false, planEnabled: false };
  }
  applyChatGPTStatus(next);
}

// Before NEW work: a sign-in, sign-out or same-profile reauthorization made
// since the last refresh (from the CLI while the app runs, for example) must
// rebuild the services, or a new job would reuse a binding to an ended grant.
// Synchronous and network-free. A store read failure keeps the cached status;
// the stale binding then fails closed on its first request.
function syncChatGPTStatusForNewWork(): void {
  let next: ChatGPTStatusPayload;
  try {
    next = getChatGPTAuth().getStatusSync();
  } catch {
    return;
  }
  applyChatGPTStatus(next);
}

function applyChatGPTStatus(next: ChatGPTStatusPayload): void {
  const before = configService.getChatGPTStatus();
  configService.setChatGPTStatus(next);
  if (chatGPTBindingChanged(before, configService.getChatGPTStatus())) {
    geminiService = createGeminiService();
    textRouteReplaced();
    agentService = null;
    broadcastConfigChanged();
  }
}

// Pending agent confirmation resolvers keyed by request id. The renderer responds
// via the 'agent-confirm-response' IPC and we resolve the promise the agent is awaiting.
// If the window goes away (reload, crash, close) before the user answers, we
// auto-reject so the awaiting agent-chat call can unwind instead of hanging.
const pendingConfirms = new Map<string, (approved: boolean) => void>();
let confirmIdCounter = 0;

function rejectAllPendingConfirms(): void {
  for (const resolver of pendingConfirms.values()) {
    try {
      resolver(false);
    } catch {
      /* ignore */
    }
  }
  pendingConfirms.clear();
}
let recordingMaxTimer: NodeJS.Timeout | null = null;
let recordingReminderTimer: NodeJS.Timeout | null = null;
let recordingAutoStopAbortTimer: NodeJS.Timeout | null = null;
// The grace timer, the renderer's stop invoke, and the crash/quit finalizers can
// all call audioRecorder.stopRecording() for the same session (recorder caches the
// result and replays it). This flag ensures the "stopped" notification fires once.
let recordingNotificationFired = false;
function fireStoppedNotificationOnce() {
  if (recordingNotificationFired) return;
  recordingNotificationFired = true;
  notificationService.notifyRecordingStopped();
}
// Tracks async finalize work (crash-path stop + remux) so before-quit can await
// it. Without this, main can exit while the async chain is still running and the
// partial file ends up without a Duration header.
let pendingFinalize: Promise<void> = Promise.resolve();
let pendingFinalizeCount = 0;
function trackFinalize(work: Promise<void>): void {
  pendingFinalizeCount += 1;
  const settled = work
    .catch(() => {})
    .finally(() => {
      pendingFinalizeCount -= 1;
    });
  pendingFinalize = pendingFinalize.then(() => settled);
}

function createGeminiService(opts: { transcriptionOnly?: boolean } = {}): GeminiService | null {
  if (opts.transcriptionOnly ? !configService.hasTranscriptionAuth() : !configService.hasAiAuth()) {
    return null;
  }
  // An unresolvable transcription selection (ChatGPT + auto, retired codex)
  // still builds the service: summary, report regeneration and the agent
  // work, and transcription refuses with the resolution's message.
  const stt = configService.getTranscriptionResolution();
  return new GeminiService({
    provider: configService.getAiProvider(),
    transcriptionProvider: stt.provider,
    transcriptionUnavailableMessage: stt.message,
    apiKey: configService.getGeminiApiKey(),
    sonioxApiKey: configService.getSonioxApiKey(),
    openaiApiKey: configService.getOpenAiApiKey(),
    openaiTranscriptionModel: configService.getOpenAiTranscriptionModel(),
    chatgptModel: configService.getChatGPTModel(),
    knownWords: configService.getKnownWords(),
    proModel: configService.getGeminiModel(),
    flashModel: configService.getGeminiFlashModel(),
    thinkingLevel: configService.getGeminiThinkingLevel(),
    transcriptionOnly: opts.transcriptionOnly,
    dataPath: app.getPath('userData'),
  });
}

// Lazy get-or-create for the module-scope geminiService slot. Handlers that
// may run before the eager init in createWindow() (e.g. merge-recordings
// triggered immediately after a credentials change) use this so they don't
// hit a stale null. Returns null when no AI credentials are configured.
function ensureGeminiService(): GeminiService | null {
  syncChatGPTStatusForNewWork();
  if (geminiService) return geminiService;
  geminiService = createGeminiService();
  textRouteReplaced();
  return geminiService;
}

// Chunked live-caption snippets need only the batch STT backend, so with no
// text-provider credentials (signed-out ChatGPT plus an explicit OpenAI or
// Soniox backend, say) a transcription-only service still serves them. It
// holds no ChatGPT binding and refuses every text task.
let liveTranscriptionService: GeminiService | null = null;
function ensureLiveTranscriptionService(): GeminiService | null {
  const service = ensureGeminiService();
  if (service) return service;
  liveTranscriptionService ??= createGeminiService({ transcriptionOnly: true });
  return liveTranscriptionService;
}

// Why chunked live captions cannot run as configured (null when they can).
function chunkedLiveCaptionsIssue(translate: boolean): string | null {
  syncChatGPTStatusForNewWork();
  switch (configService.getChunkedLiveCaptionsBlocker(translate)) {
    case 'transcription':
      return configService.describeMissingTranscriptionAuth();
    case 'ai':
      return `${formatAiCredentialsError()} Turn off translation to show captions without it.`;
    default:
      return null;
  }
}

async function resolveOpenAiRealtimeBearer(
  config: LiveSttProviderConfig,
): Promise<OpenAiRealtimeBearer | null> {
  // Allowlist, not a denylist: this resolves the OpenAI Realtime bearer, so any
  // provider that is not an OpenAI path (gemini, soniox, chunked, and anything
  // added later) must fall through to its own session.
  if (config.provider !== 'auto' && config.provider !== 'openai') return null;
  const openaiApiKey = config.openaiApiKey?.trim();
  if (openaiApiKey) return { token: openaiApiKey, source: 'apiKey' };

  // Never a ChatGPT sign-in token: SIWC excludes audio and Realtime.
  console.warn('OpenAI Realtime requires a standard OpenAI API key.');
  return null;
}

async function createOpenAiRealtimeClientConfigForLive(config: LiveSttProviderConfig) {
  return await createOpenAiRealtimeClientConfig(config, resolveOpenAiRealtimeBearer);
}

const liveSessionService = new LiveSessionService({
  getDataPath: () => app.getPath('userData'),
  ensureGeminiService,
  ensureTranscriptionService: ensureLiveTranscriptionService,
  // Snippets only: once a session is running, an untranslatable caption is
  // kept with a per-segment translation error rather than ending captions.
  getChunkedCaptionsIssue: () => chunkedLiveCaptionsIssue(false),
  getAgentService,
  formatAiCredentialsError,
  getLiveSttConfig: () => ({
    provider: configService.getLiveSttProvider(),
    openaiApiKey: configService.getOpenAiApiKey(),
    geminiApiKey: configService.getGeminiApiKey(),
    sonioxApiKey: configService.getSonioxApiKey(),
    openaiLiveTranscriptionModel: configService.getOpenAiLiveTranscriptionModel(),
    openaiLiveTranslationModel: configService.getOpenAiLiveTranslationModel(),
    language: configService.getLiveSttLanguage(),
    translationLanguage: configService.getLiveTranslationLanguage(),
    // Soniox takes the glossary as `context.terms` on the realtime socket.
    knownWords: configService.getKnownWords(),
  }),
  createRealtimeClientConfig: createOpenAiRealtimeClientConfigForLive,
  getTextRouteEpoch: () => textRouteEpoch,
  getActiveRecording: () => audioRecorder.getActiveRecording(),
  emitEvent: (event) => sendToMainWindow('live-session-event', event),
});
onTextRouteChanged = () => liveSessionService.onTextRouteChanged();

// Recording capture runs in an owned hidden renderer (src/captureHost.ts)
// and RecordingController is the single authority for its state. The visible
// window only subscribes, so reloading, hiding or destroying it never stops a
// recording; tray, shortcut, meeting and display triggers call the
// controller directly.
const captureHost = new CaptureHostWindow({
  preloadPath: path.join(__dirname, 'preload.js'),
  pagePath: defaultCapturePagePath(__dirname),
  backgroundTestMode,
  onLost: (detail) => {
    // Live captions captured in the host end with it ('renderer-lost'); the
    // recording finalize below joins that drain.
    const liveDrain = liveCaptureRouter.hostLost().catch((err) => {
      console.error('Failed to end live captions after capture host loss:', err);
      reportError(err, { operation: 'live.host-lost', severity: 'warning' });
    });
    // An idle host closing (app quit) loses nothing.
    if (recordingController.isIdle()) {
      trackFinalize(liveDrain);
      return;
    }
    reportError(new Error(detail), { operation: 'recording.host-lost', severity: 'error' });
    trackFinalize(recordingController.hostLost(detail).then(() => {}));
  },
  // A lost host can no longer stop the audiotee capture it started.
  onReleased: () => {
    systemAudioService.stop().catch((err) => console.warn('System audio stop failed:', err));
  },
});

function sendToMainWindow(channel: string, payload?: unknown): void {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}

const recordingController: RecordingController = new RecordingController({
  host: captureHost,
  recorder: audioRecorder,
  finalizeFile: (liveDrain, onClosed) => stopRecordingWithHints(liveDrain, onClosed),
  // MediaRecorder writes no Duration element to the WebM header, so players
  // like Chrome/QuickTime show "0:00" until they scan the whole file. An
  // ffmpeg `-c copy` remux adds Duration + Cues in ~1s without re-encoding.
  // Silently skipped if ffmpeg isn't available.
  afterFinalize: (filePath) => remuxRecordingHeader(filePath),
  // Notes persist with the audio so they survive even if the user transcribes
  // later; transcribe-audio falls back to this sidecar when its own arg is missing.
  saveNotes: async (filePath, notes) => {
    const liveNotes = sanitizeLiveNotes(notes);
    if (liveNotes && liveNotes.length > 0)
      await metadataService.saveMetadata(filePath, { liveNotes });
  },
  captureSettings: () => ({
    deviceId: configService.getAudioDeviceId() || '',
    recordSystemAudio: configService.getRecordSystemAudio(),
  }),
  autoMode: {
    enabled: () => configService.getAutoMode(),
    minSeconds: () => Number(configService.getMinRecordingSeconds()) || 0,
    credentialIssue: () => {
      syncChatGPTStatusForNewWork();
      const resolution = configService.getTranscriptionResolution();
      const check = {
        hasAiAuth: configService.hasAiAuth(),
        transcriptionProvider: resolution.provider ?? null,
        transcriptionProviderIssue: resolution.message,
      };
      return check.hasAiAuth && configService.hasTranscriptionAuth()
        ? null
        : autoModeSkipMessage(check);
    },
    start: async ({ filePath, title, notes }) => {
      const { jobId, result } = await startAudioTranscription(ipcContext, filePath, notes, {
        autoExport: true,
        recordingTitle: title,
      });
      result.catch((err) => {
        console.error('Auto mode transcription failed:', err);
        reportError(err, { operation: 'recording.auto-mode', severity: 'error' });
      });
      return jobId;
    },
    isRunning: () =>
      transcriptionJobs
        .list()
        .jobs.some(
          (job) => job.status === 'running' && job.kind === 'transcribe' && job.origin === 'auto',
        ),
  },
  isQuitting: () => !!global.isQuitting,
  // Live captions ride on the recording's audio, so stopping the recording
  // ends them (the host flushes their tail first); late finals still reach
  // the recording's hint history.
  beginLiveDrain: () => liveCaptureRouter.stopActive('user'),
  onSessionStarted: ({ title }) => startRecordingSessionSideEffects(title),
  onSessionEnded: (result) => {
    finalizeRecordingSession();
    if (result.success) fireStoppedNotificationOnce();
  },
  emit: (snapshot) => sendToMainWindow('recording-state-changed', snapshot),
  reportError: (error, operation) => {
    console.error(`${operation} failed:`, error);
    reportError(error, { operation, severity: 'warning' });
  },
});

// Live captions are captured in the same hidden host, from the recording's
// processed audio; main routes start/stop there (src/liveCaptureRouter.ts).
// The visible window only observes 'live-session-event' and the snapshot, so
// reloading or destroying it never ends a live session.
const liveCaptureRouter = new LiveCaptureRouter({
  service: liveSessionService,
  host: {
    available: () =>
      recordingController.snapshot().phase === 'recording' && !!captureHost.current(),
    startLive: (command) => captureHost.sendLive(command),
    stopLive: (liveSessionId) => captureHost.sendLive({ type: 'live-stop', liveSessionId }),
    setTranslate: (liveSessionId, translate) =>
      captureHost.sendLive({ type: 'live-translate', liveSessionId, translate }),
  },
  emit: (event) => sendToMainWindow('live-session-event', event),
  reportError: (error, operation) => {
    console.error(`${operation} failed:`, error);
    reportError(error, { operation, severity: 'warning' });
  },
});

// Title typed in the visible window, used when a recording starts without it
// (tray, shortcut, meeting or display trigger) as the record button did.
let recordingTitleDraft = '';
function requestRecordingStart(): void {
  void recordingController.requestStart({ title: recordingTitleDraft }).then((result) => {
    // No session started, so a meeting end must not stop a later manual one.
    if (!result.success) meetingAutoStartedRecording = false;
  });
}

function requestRecordingStop(reason: RecordingStopReason): void {
  void recordingController.requestStop(reason);
}

function registerGlobalShortcut() {
  if (backgroundTestMode) return;
  try {
    const shortcut = configService.getGlobalShortcut();

    // Check if accessibility permissions are granted on macOS
    if (process.platform === 'darwin') {
      if (!systemPreferences.isTrustedAccessibilityClient(false)) {
        console.log('Accessibility permission not granted for global shortcuts');
        // Request permission
        systemPreferences.isTrustedAccessibilityClient(true);
        return;
      }
    }

    // Unregister any existing shortcut first
    globalShortcut.unregisterAll();

    const success = globalShortcut.register(shortcut, () => {
      handleGlobalShortcutTrigger();
    });

    if (success) {
      console.log(`Global shortcut ${shortcut} registered successfully`);
    } else {
      console.error(`Failed to register global shortcut ${shortcut}`);
    }
  } catch (error) {
    console.error('Error registering global shortcut:', error);
    reportError(error, { operation: 'shortcut.register', severity: 'warning' });
  }
}

function handleGlobalShortcutTrigger() {
  // Same logic as a tray click; starts without bringing any window to front.
  if (!recordingController.isIdle()) requestRecordingStop('shortcut');
  else requestRecordingStart();
}

function compareSemver(a: string, b: string): number {
  const pa = a.split('.').map((n) => Number.parseInt(n, 10));
  const pb = b.split('.').map((n) => Number.parseInt(n, 10));
  for (let i = 0; i < 3; i++) {
    const x = Number.isFinite(pa[i]) ? pa[i] : 0;
    const y = Number.isFinite(pb[i]) ? pb[i] : 0;
    if (x !== y) return x - y;
  }
  return 0;
}

async function checkAndShowReleaseNotes() {
  if (!app.isPackaged) {
    console.log('Release notes check: skipped (not packaged, dev mode)');
    return;
  }

  const current = app.getVersion();
  const lastSeen = configService.getLastSeenVersion();
  console.log(`Release notes check: current=${current} lastSeen=${lastSeen ?? '<none>'}`);

  // First-run (fresh install): record current version silently.
  if (!lastSeen) {
    console.log('Release notes check: first-run, recording current version silently');
    configService.setLastSeenVersion(current);
    return;
  }

  // Same version or downgrade: bring lastSeen in sync but never show older notes.
  if (compareSemver(current, lastSeen) <= 0) {
    console.log('Release notes check: not newer than lastSeen, skipping modal');
    if (lastSeen !== current) configService.setLastSeenVersion(current);
    return;
  }

  // Upgrade: only mark the version as seen once we've successfully handed the
  // notes to the renderer. If the fetch fails (offline, GitHub rate limits) or
  // the window is gone, retry on the next launch so the user doesn't miss them.
  console.log(`Release notes check: upgrade detected (${lastSeen} -> ${current}), fetching notes`);
  const notes = await fetchReleaseNotes(current);
  if (!notes || !mainWindow || mainWindow.isDestroyed()) {
    console.log('Release notes check: fetch failed or window gone, will retry on next launch');
    return;
  }

  const payload = { version: current, body: notes.body, url: notes.url };
  const send = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.webContents.send('show-release-notes', payload);
    configService.setLastSeenVersion(current);
    console.log(`Release notes check: modal delivered for ${current}, lastSeenVersion updated`);
  };
  if (mainWindow.webContents.isLoading()) {
    mainWindow.webContents.once('did-finish-load', send);
  } else {
    send();
  }
}

// Watch the recordings directory for external changes (CLI runs, manual file
// ops) and push a refresh to the renderer so the list stays in sync without
// requiring a manual reload. Debounced because some operations (a merge
// concat) write through multiple events in quick succession.
let recordingsWatcher: fs.FSWatcher | null = null;
let recordingsWatcherTimer: NodeJS.Timeout | null = null;
let recordingsWatcherRetry: NodeJS.Timeout | null = null;
function startRecordingsWatcher(): void {
  if (recordingsWatcher) return;
  const dir = path.join(app.getPath('userData'), 'recordings');
  fs.mkdirSync(dir, { recursive: true });
  try {
    recordingsWatcher = fs.watch(dir, (_eventType, filename) => {
      // Skip transient files created during transcription (ffmpeg segments and
      // codex pre-conversion temps). Without this, every temp write fires
      // `recordings-changed`, the renderer re-renders the list, and the
      // transcribing row's inline progress UI is wiped from the DOM mid-run.
      // Falsy filename (which some platforms emit) falls through to emit.
      if (typeof filename === 'string' && isTranscriptionTempFile(filename)) return;
      if (recordingsWatcherTimer) clearTimeout(recordingsWatcherTimer);
      recordingsWatcherTimer = setTimeout(() => {
        recordingsWatcherTimer = null;
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('recordings-changed');
        }
      }, 250);
    });
    recordingsWatcher.on('error', (err) => {
      console.warn('recordings watcher error:', err);
    });
    // fs.watch holds an inode handle. If recordings/ is deleted and recreated
    // externally, the OS fires 'close' and the watcher silently dies on the
    // dead inode. Re-arm on close so a manual rm -rf doesn't permanently break
    // live refresh.
    recordingsWatcher.on('close', () => {
      recordingsWatcher = null;
      if (global.isQuitting) return;
      if (recordingsWatcherRetry) clearTimeout(recordingsWatcherRetry);
      recordingsWatcherRetry = setTimeout(() => {
        recordingsWatcherRetry = null;
        startRecordingsWatcher();
      }, 1000);
    });
  } catch (err) {
    console.warn('Failed to start recordings watcher:', err);
  }
}

// Whether the main window's page subscribed to its requests (main-ui-ready).
// A request made before then (Settings from the tray or menu on a window being
// recreated) waits instead of reaching a page that is not listening yet.
let mainUiReady = false;
let pendingOpenConfig = false;

function openConfigInMainWindow(): void {
  const win = showMainWindow();
  if (!win) return;
  if (mainUiReady) win.webContents.send('open-config');
  else pendingOpenConfig = true;
}

ipcMain.on('main-ui-ready', (event) => {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return;
  mainUiReady = true;
  if (pendingOpenConfig) {
    pendingOpenConfig = false;
    event.sender.send('open-config');
  }
});

function createWindow() {
  mainUiReady = false;
  mainWindow = new BrowserWindow({
    show: !backgroundTestMode,
    focusable: !backgroundTestMode,
    skipTaskbar: backgroundTestMode,
    width: 1200,
    height: 850,
    minWidth: 480,
    minHeight: 520,
    webPreferences: {
      backgroundThrottling: !backgroundTestMode,
      additionalArguments: backgroundTestMode ? ['--listener-background-test'] : [],
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js'),
    },
    title: 'Listener.AI',
    icon: path.join(__dirname, '../assets/icon.png'),
  });

  // Load the Vite-built renderer entry. After tsc compilation __dirname is
  // `dist/`, so dist/renderer/index.html resolves correctly.
  const indexPath = path.join(__dirname, 'renderer', 'index.html');
  console.log('Loading index.html from:', indexPath);
  console.log('App packaged:', app.isPackaged);
  console.log('__dirname:', __dirname);

  mainWindow.loadFile(indexPath).catch((err) => {
    console.error('Failed to load index.html:', err);
    if (!backgroundTestMode) {
      dialog.showErrorBox(
        'Loading Error',
        `Failed to load application UI: ${err.message}\n\nPath: ${indexPath}`,
      );
    }
  });

  // Open DevTools in development or if there's an error
  if (!app.isPackaged && !backgroundTestMode) {
    mainWindow.webContents.openDevTools();
  }

  // Also open DevTools if page fails to load
  mainWindow.webContents.on('did-fail-load', () => {
    console.error('Page failed to load');
    if (!backgroundTestMode) mainWindow?.webContents.openDevTools();
  });

  // Handle window close events
  mainWindow.on('close', (event) => {
    // On macOS, hide the window instead of closing when Cmd+W is pressed
    // unless we're actually quitting the app
    if (process.platform === 'darwin' && !global.isQuitting) {
      event.preventDefault();
      mainWindow?.hide();
      return false;
    }
  });

  mainWindow.on('closed', () => {
    rejectAllPendingConfirms();
    mainWindow = null;
  });

  // Reload or crash drops the renderer that would answer a confirm prompt;
  // unblock any waiting agent call so it returns cleanly instead of hanging.
  mainWindow.webContents.on('did-start-navigation', (_e, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) {
      rejectAllPendingConfirms();
      mainUiReady = false;
    }
  });
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    reportError(new Error(`Renderer process gone: ${details.reason}`), {
      operation: 'renderer.crash',
      severity: 'fatal',
      extra: { reason: details.reason, exitCode: details.exitCode },
    });
    rejectAllPendingConfirms();
    // Recording and live-caption capture live in the hidden capture host, so
    // a crash of this window leaves both running; the reloaded page reattaches.
  });
}

// Recreates the visible window when it was destroyed (Win/Linux close) and
// rebinds the services that hold it. Returns the current window.
function ensureMainWindow(): BrowserWindow | null {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    if (mainWindow) {
      autoUpdaterService.setMainWindow(mainWindow);
      notificationService.setMainWindow(mainWindow);
    }
  }
  return mainWindow;
}

// Explicit user request to see the app (tray "Open", Dock click). Never used
// by recording triggers (Background Recording Policy).
function showMainWindow(): BrowserWindow | null {
  const win = ensureMainWindow();
  if (win && !backgroundTestMode) {
    win.show();
    win.focus();
  }
  return win;
}

app.whenReady().then(async () => {
  // Run the one-shot v1 -> v2 transcription folder migration BEFORE anything
  // else can touch the transcriptions directory (window creation, Drive sync
  // timer, recording watcher). A partial migration would leave some folders
  // v1 (unreadable to the v2-only runtime) and others v2 -- so on failure we
  // log + show a dialog + quit rather than proceed with broken state.
  try {
    const result = await autoMigrateLegacyOnStartup(getDataPath(), {
      onProgress: (current, total, name) => {
        console.log(`[migrate] (${current}/${total}) ${name}`);
      },
    });
    if (result.migrated.length > 0) {
      console.log(
        `[migrate] Migrated ${result.migrated.length} legacy meeting${result.migrated.length === 1 ? '' : 's'} to v2.` +
          ` Backup: ${result.backupDir}`,
      );
    }
    // Clean up backup directories older than 30 days. Best-effort; never fatal.
    gcLegacyBackups(getDataPath()).catch((err) => console.warn('[migrate] backup GC failed:', err));
    // A failed restore must stop startup before readers see a partial swap.
    for (const folder of await recoverInterruptedRegenerations(getDataPath(), { strict: true })) {
      console.log(`[regenerate] Restored ${folder} after an interrupted regenerate.`);
    }
  } catch (err) {
    console.error('[startup] migration or note recovery failed:', err);
    const message = err instanceof Error ? err.message : 'Unknown error preparing your meetings.';
    if (!backgroundTestMode) {
      dialog.showErrorBox(
        'Listener.AI could not start',
        `Preparing your existing meetings failed:\n\n${message}\n\n` +
          `Your files were kept under ${getDataPath()}. The app will now quit. ` +
          `Please report this to the maintainer.`,
      );
    }
    app.quit();
    return;
  }

  // Backfill notes whose meta.audioFile still names a pre-rename recording
  // (#209). Best-effort: a failure only leaves those notes as they were.
  try {
    const sidecars = await repairRenamedRecordingSidecars(getDataPath());
    if (
      sidecars.repaired.length > 0 ||
      sidecars.ambiguous.length > 0 ||
      sidecars.failed.length > 0
    ) {
      console.log(
        `[audio-repair] Repaired ${sidecars.repaired.length} recording sidecar(s);` +
          ` skipped ${sidecars.ambiguous.length} ambiguous; ${sidecars.failed.length} failed.`,
      );
    }
    const repair = await repairMissingAudioFiles(getDataPath());
    if (repair.repaired.length > 0 || repair.ambiguous.length > 0 || repair.failed.length > 0) {
      console.log(
        `[audio-repair] Repaired ${repair.repaired.length} note audio path(s);` +
          ` skipped ${repair.ambiguous.length} ambiguous; ${repair.failed.length} failed.`,
      );
    }
  } catch (err) {
    console.warn('[audio-repair] failed:', err);
  }

  // Prime the cached ChatGPT sign-in status before the first service build,
  // so a signed-in ChatGPT user is not reported as unconfigured at launch.
  // Failures are logged inside and leave the status disconnected.
  await refreshChatGPTStatus();

  // Create menu with DevTools option
  const template = [
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'pasteAndMatchStyle' },
        { role: 'delete' },
        { type: 'separator' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        {
          label: 'Toggle Developer Tools',
          accelerator: process.platform === 'darwin' ? 'Cmd+Option+I' : 'Ctrl+Shift+I',
          click: () => {
            if (mainWindow) {
              mainWindow.webContents.toggleDevTools();
            }
          },
        },
        { type: 'separator' },
        { role: 'reload' },
        { role: 'forceReload' },
      ],
    },
    {
      label: 'Window',
      submenu: [
        { role: 'minimize' },
        {
          role: 'close',
          accelerator: 'CmdOrCtrl+W',
        },
      ],
    },
    {
      label: 'Help',
      submenu: [
        {
          label: 'Release Notes...',
          click: () => {
            console.log('Release notes menu: clicked, sending open-release-history');
            if (mainWindow && !mainWindow.isDestroyed()) {
              if (!backgroundTestMode && !mainWindow.isVisible()) mainWindow.show();
              mainWindow.webContents.send('open-release-history');
            }
          },
        },
        {
          label: autoUpdaterService.getManualUpdateLabel(),
          click: () => {
            autoUpdaterService.checkForUpdatesManually();
          },
        },
      ],
    },
  ];

  if (process.platform === 'darwin') {
    template.unshift({
      label: app.getName(),
      submenu: [
        { role: 'about' } as any,
        { type: 'separator' } as any,
        {
          label: 'Settings...',
          accelerator: 'Cmd+,',
          click: () => openConfigInMainWindow(),
        },
        { type: 'separator' } as any,
        {
          label: autoUpdaterService.getManualUpdateLabel(),
          click: () => {
            autoUpdaterService.checkForUpdatesManually();
          },
        },
        { type: 'separator' } as any,
        {
          label: 'Quit Listener.AI',
          accelerator: 'Cmd+Q',
          click: () => {
            global.isQuitting = true;
            app.quit();
          },
        },
      ],
    });
  }

  const menu = Menu.buildFromTemplate(template as any);
  Menu.setApplicationMenu(menu);

  // macOS system-audio capture goes through SystemAudioService (audiotee /
  // Core Audio Tap) via dedicated IPC -- see ipcMain.handle('system-audio-start')
  // below. We only need setDisplayMediaRequestHandler for non-macOS platforms,
  // where audio: 'loopback' is genuinely supported (Windows, partial on Linux).
  if (process.platform !== 'darwin') {
    session.defaultSession.setDisplayMediaRequestHandler(async (_request, callback) => {
      const reject = () => {
        try {
          callback({});
        } catch {
          /* intentional */
        }
      };
      try {
        const sources = await desktopCapturer.getSources({ types: ['screen'] });
        if (sources.length === 0) {
          reject();
          return;
        }
        callback({ video: sources[0], audio: 'loopback' });
      } catch (err) {
        console.warn('display-media handler: getSources failed:', err);
        reject();
      }
    });
  }

  if (backgroundTestMode && process.platform === 'darwin') await app.dock?.hide();
  createWindow();

  // Initialize menu bar manager
  if (mainWindow) {
    if (!backgroundTestMode)
      menuBarManager.init({
        isRecording: () => !recordingController.isIdle(),
        startRecording: () => requestRecordingStart(),
        stopRecording: () => requestRecordingStop('tray'),
        openWindow: () => {
          showMainWindow();
        },
        openPreferences: () => openConfigInMainWindow(),
      });
    // Set main window for auto-updater and notifications
    autoUpdaterService.setMainWindow(mainWindow);
    notificationService.setMainWindow(mainWindow);
  }

  startRecordingsWatcher();

  // Kick off initial + periodic update checks once the renderer can receive IPC.
  if (!backgroundTestMode) {
    autoUpdaterService.checkForUpdates();
    autoUpdaterService.startPeriodicCheck();
  }

  // Show release notes on first launch after an update.
  checkAndShowReleaseNotes().catch((err) => {
    console.error('Release notes check failed:', err);
  });

  // Register global shortcut
  registerGlobalShortcut();

  // Start Google Drive sync timer if the user previously enabled it. The
  // timer is a no-op when sync is disabled or unauthenticated.
  refreshGoogleSyncTimer();

  // Initialize meeting detector
  if (!backgroundTestMode && configService.getMeetingDetection()) {
    meetingDetector.start();
  }

  meetingDetector.on('meeting-started', (info: { app: string; detectedAt: Date }) => {
    notificationService.notifyMeetingDetected(info.app);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('meeting-status-changed', { active: true, app: info.app });
    }
    // Auto-start recording if not already recording
    if (recordingController.isIdle()) {
      meetingAutoStartedRecording = true;
      requestRecordingStart();
    }
  });

  meetingDetector.on('meeting-ended', (info: { app: string; duration: number }) => {
    notificationService.notifyMeetingEnded(info.app);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('meeting-status-changed', { active: false, app: info.app });
    }
    // Only stop recording if we auto-started it (don't interrupt manual recordings)
    if (meetingAutoStartedRecording && !recordingController.isIdle()) {
      meetingAutoStartedRecording = false;
      requestRecordingStop('meeting-end');
    }
  });

  // Initialize display detector
  if (!backgroundTestMode && configService.getDisplayDetection()) {
    displayDetector.start();
  }

  displayDetector.on('display-connected', () => {
    if (recordingController.isIdle()) {
      notificationService.notifyDisplayDetected(() => {
        // User clicked/allowed -- start recording silently
        if (recordingController.isIdle()) requestRecordingStart();
      });
    }
  });

  // The hidden capture host is a window too, so check the main window itself.
  app.on('activate', () => {
    if (!mainWindow || mainWindow.isDestroyed()) ensureMainWindow();
  });
});

app.on('window-all-closed', () => {
  // Don't quit the app when all windows are closed
  // The app should continue running in the system tray
  if (process.platform === 'darwin') {
    // On macOS, keep the app running (standard behavior)
  }
  // On other platforms, the app continues running in tray
});

// Handle app quit. A recording is flushed by the capture host (short grace,
// no auto mode) and finalized before the app exits; finalize work already in
// flight (a lost capture host) is awaited, bounded. Quit is deferred with
// preventDefault and re-issued once, so this handler cannot loop.
const QUIT_STOP_GRACE_MS = 3_000;
const QUIT_FINALIZE_WAIT_MS = 5_000;
let quitPreparation: Promise<void> | null = null;
let quitPrepared = false;
app.on('before-quit', (event) => {
  meetingDetector.stop();
  displayDetector.stop();
  autoUpdaterService.stopPeriodicCheck();
  global.isQuitting = true;

  if (quitPrepared) return;
  if (quitPreparation) {
    event.preventDefault();
    return;
  }
  if (recordingController.isIdle() && pendingFinalizeCount === 0) return;
  event.preventDefault();
  // One deadline for the whole quit. Capture stops at once and the audio file
  // is closed (by the host's stop, or by force after QUIT_STOP_GRACE_MS)
  // before a live-caption drain is awaited, so the remaining waits (late live
  // finals into the hint history, a provider's reply, the header remux) are
  // cut off at the deadline rather than holding quit for up to the 15s flush
  // cap: the recording survives, a late hint or caption may not.
  const deadline = Date.now() + QUIT_STOP_GRACE_MS + QUIT_FINALIZE_WAIT_MS;
  const untilDeadline = () =>
    new Promise<'deadline'>((resolve) =>
      setTimeout(() => resolve('deadline'), Math.max(0, deadline - Date.now())),
    );
  quitPreparation = (async () => {
    if (!recordingController.isIdle()) {
      console.warn('Quit requested during recording; finalizing the file before exit');
      try {
        const r = await Promise.race([
          recordingController.requestStop('quit', {
            graceMs: QUIT_STOP_GRACE_MS,
            autoMode: false,
          }),
          untilDeadline(),
        ]);
        if (r === 'deadline') {
          console.warn('Quit: stopped waiting for the recording drain (live captions or hints).');
        } else if (r?.success && r.filePath) {
          console.log(`Recording saved on quit: ${r.filePath}`);
        }
      } catch (err) {
        console.error('Failed to finalize recording on quit:', err);
        reportError(err, { operation: 'recording.finalizeOnQuit', severity: 'error' });
      }
    }
    // Remux etc. of a finalize started elsewhere must not be killed mid-spawn.
    await Promise.race([pendingFinalize, untilDeadline()]).catch(() => {});
  })().finally(() => {
    quitPrepared = true;
    app.quit();
  });
});

// Unregister all shortcuts when app quits
app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  if (recordingsWatcher) {
    recordingsWatcher.close();
    recordingsWatcher = null;
  }
  if (recordingsWatcherTimer) {
    clearTimeout(recordingsWatcherTimer);
    recordingsWatcherTimer = null;
  }
  if (recordingsWatcherRetry) {
    clearTimeout(recordingsWatcherRetry);
    recordingsWatcherRetry = null;
  }
});

function clearRecordingTimers() {
  if (recordingMaxTimer) {
    clearTimeout(recordingMaxTimer);
    recordingMaxTimer = null;
  }
  if (recordingReminderTimer) {
    clearInterval(recordingReminderTimer);
    recordingReminderTimer = null;
  }
  if (recordingAutoStopAbortTimer) {
    clearTimeout(recordingAutoStopAbortTimer);
    recordingAutoStopAbortTimer = null;
  }
}

// Shared session teardown for stop, abort, crash, and quit paths.
function finalizeRecordingSession() {
  clearRecordingTimers();
  menuBarManager.updateRecordingState(false);
  meetingAutoStartedRecording = false;
}

// IPC handlers for recording functionality
// FFmpeg handlers
ipcMain.handle('check-ffmpeg', async () => {
  const ffmpegPath = await ffmpegManager.ensureFFmpeg();
  return { available: !!ffmpegPath, path: ffmpegPath };
});

ipcMain.handle('download-ffmpeg', async () => {
  try {
    const ffmpegPath = await ffmpegManager.downloadFFmpeg((progress) => {
      if (mainWindow) {
        mainWindow.webContents.send('ffmpeg-download-progress', progress);
      }
    });
    return { success: true, path: ffmpegPath };
  } catch (error) {
    if (!(error instanceof Error) || error.message !== 'Download cancelled') {
      reportError(error, { operation: 'ffmpeg.download', severity: 'error' });
    }
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
});

ipcMain.handle('cancel-ffmpeg-download', async () => {
  ffmpegManager.cancelDownload();
  return { success: true };
});

// Domain-grouped IPC handlers (delete-meeting / export-recording-m4a /
// merge-recordings / transcribe-audio / cancel-transcription / google-oauth-*
// / google-drive-sync-*) live under src/ipc/. Each domain registers itself in
// src/ipc/register.ts; main keeps owning the singletons and exposes them
// through this one ctx object.
const ipcContext: IpcContext = {
  getMainWindow: () => mainWindow,
  configService,
  notificationService,
  ffmpegManager,
  ensureGeminiService,
  maybeAutoSync,
  restoreCloudAudio: restoreRecordingAudio,
  isContainedTranscriptionPath,
  formatAiCredentialsError,
  serializeTranscriptionError,
  sanitizeLiveNotes,
  applyConfigSideEffects,
  broadcastConfigChanged,
  getNotionService,
  getSlackService,
  openExternal: (url) => void shell.openExternal(url),
  isAudioInUse,
  getActiveRecordingPath: () => audioRecorder.getActiveRecording()?.filePath,
};
registerAllIpc(ipcContext);

// Paths whose header remux is rewriting the file right now.
const remuxingPaths = new Set<string>();

// In-process users of a recording that read leases cannot see: the active
// capture, a header remux, and running transcription/merge jobs (including
// merge sources and a renamed recording's new name).
function isAudioInUse(audioPath: string): boolean {
  const keys = new Set(pathKeys(audioPath));
  const matches = (p: string | undefined) => !!p && pathKeys(p).some((k) => keys.has(k));
  if (matches(audioRecorder.getActiveRecording()?.filePath)) return true;
  for (const p of remuxingPaths) if (matches(p)) return true;
  for (const job of transcriptionJobs.list().jobs) {
    if (job.status !== 'running') continue;
    if (job.aliases.some((k) => keys.has(k))) return true;
    const paths = [
      job.filePath,
      ...job.paths,
      ...(job.sourcePaths ?? []),
      job.mergedAudioPath,
      job.newFilePath,
    ];
    if (paths.some(matches)) return true;
  }
  return false;
}

// Main-side session effects of a recording the controller started: tray
// state, max-duration auto stop and reminders. Cleared by
// finalizeRecordingSession when the controller finalizes.
function startRecordingSessionSideEffects(title: string): void {
  clearRecordingTimers();
  recordingNotificationFired = false;
  menuBarManager.updateRecordingState(true, title);

  const maxMinutes = configService.getMaxRecordingMinutes();
  if (maxMinutes > 0) {
    recordingMaxTimer = setTimeout(
      () => {
        recordingMaxTimer = null;
        if (recordingController.isIdle()) return;
        notificationService.notifyRecordingAutoStopped(maxMinutes);
        sendToMainWindow('recording-auto-stopped', { reason: 'maxDuration', maxMinutes });
        // requestStop force-finalizes after its grace window if the capture
        // host is hung and never reports stopped.
        requestRecordingStop('max-duration');
      },
      maxMinutes * 60 * 1000,
    );
  }

  const reminderMinutes = configService.getRecordingReminderMinutes();
  if (reminderMinutes > 0) {
    let elapsed = 0;
    recordingReminderTimer = setInterval(
      () => {
        elapsed += reminderMinutes;
        if (!recordingController.isIdle()) {
          notificationService.notifyRecordingReminder(elapsed);
        }
      },
      reminderMinutes * 60 * 1000,
    );
  }
}

// Recording state for the visible window. It reads the snapshot on load (so a
// reload or a recreated window reattaches) and follows 'recording-state-changed'.
ipcMain.handle('recording-get-state', () => recordingController.snapshot());

ipcMain.on('recording-title-draft', (_event, title: unknown) => {
  recordingTitleDraft = typeof title === 'string' ? title.slice(0, 500) : '';
});

ipcMain.handle('recording-request-start', (_event, opts?: { title?: unknown }) =>
  recordingController.requestStart({
    title: typeof opts?.title === 'string' ? opts.title.slice(0, 500) : undefined,
  }),
);

ipcMain.handle('recording-request-stop', async () => {
  const result = await recordingController.requestStop('user');
  return result
    ? { success: result.success, result }
    : { success: false, error: 'No recording in progress' };
});

ipcMain.handle('recording-add-note', (_event, note?: { text?: unknown; offsetMs?: unknown }) =>
  recordingController.addNote(note ?? {}),
);

ipcMain.handle('recording-switch-mic', async (_event, deviceId: unknown) => ({
  success: await recordingController.switchMic(typeof deviceId === 'string' ? deviceId : ''),
}));

// Capture host protocol. Every message must come from the current host.
ipcMain.on('capture-host-ready', (event) => captureHost.markReady(event.sender));

ipcMain.handle(
  'capture-host-open',
  async (event, payload?: { sessionId?: unknown; mimeType?: unknown }) => {
    if (!captureHost.owns(event.sender)) return { success: false, error: 'Not the capture host' };
    return recordingController.hostOpen(
      Number(payload?.sessionId),
      typeof payload?.mimeType === 'string' ? payload.mimeType : 'audio/webm',
    );
  },
);

ipcMain.on('capture-host-event', (event, payload: CaptureHostEvent) => {
  if (!captureHost.owns(event.sender) || !payload || typeof payload !== 'object') return;
  if (payload.type === 'mic-fallback') {
    sendToMainWindow('recording-notice', { kind: 'mic-fallback' });
    return;
  }
  recordingController.hostEvent(payload);
});

ipcMain.on('capture-host-live-event', (event, payload: CaptureHostLiveEvent) => {
  if (!captureHost.owns(event.sender) || !payload || typeof payload !== 'object') return;
  liveCaptureRouter.hostEvent(payload);
});

// Fire-and-forget chunk append from the capture host. IPC preserves order per
// sender, so chunks land on disk in the order MediaRecorder emitted them, and
// before the host's 'stopped' event.
ipcMain.on('recording-chunk', (event, data: ArrayBuffer | Uint8Array) => {
  if (!data || !captureHost.owns(event.sender)) return;
  try {
    audioRecorder.appendChunk(Buffer.from(data as ArrayBuffer));
  } catch (error) {
    console.error('Invalid chunk payload:', error);
    reportError(error, {
      operation: 'recording.appendChunk',
      severity: 'warning',
      throttleMs: CHUNK_ERROR_REPORT_THROTTLE_MS,
    });
  }
});

async function stopRecordingWithHints(
  liveDrain?: Promise<unknown>,
  onClosed?: (filePath: string) => Promise<void>,
) {
  return finishRecordingWithHints({
    activeFilePath: audioRecorder.getActiveRecording()?.filePath,
    stop: () => audioRecorder.stopRecording(),
    hints: liveSessionService,
    save: (filePath, liveHints) => metadataService.saveMetadata(filePath, { liveHints }),
    onSaveError: (error) => {
      console.error('Failed to persist recording hints:', error);
      reportError(error, { operation: 'recording.saveLiveHints', severity: 'warning' });
    },
    liveDrain,
    onClosed,
  });
}

ipcMain.handle('read-recording-live-hints', async (_, filePath: string) => {
  if (typeof filePath !== 'string' || !filePath || filePath.includes('\0'))
    return { success: false, error: 'Invalid recording path' };
  const metadata = await metadataService.getMetadata(filePath);
  if (metadata && !recordingHintsBelongToAudio(filePath, metadata))
    return { success: false, error: 'Recording metadata does not match this audio file' };
  const note = metadata?.transcriptionPath
    ? await readTranscription(metadata.transcriptionPath, { includeLiveHints: true })
    : null;
  return {
    success: true,
    liveHints: note?.liveHints ?? parseRecordingLiveHints(metadata?.liveHints),
  };
});

async function remuxRecordingHeader(filePath: string): Promise<void> {
  remuxingPaths.add(filePath);
  try {
    const ffmpegPath = await ffmpegManager.ensureFFmpeg();
    if (!ffmpegPath) return;
    const dir = path.dirname(filePath);
    const tmpPath = path.join(dir, `.remux-${path.basename(filePath)}`);
    const { spawn } = await import('child_process');
    await new Promise<void>((resolve, reject) => {
      const proc = spawn(ffmpegPath, ['-y', '-i', filePath, '-c', 'copy', tmpPath], {
        stdio: 'ignore',
      });
      proc.on('error', reject);
      proc.on('exit', (code) =>
        code === 0 ? resolve() : reject(new Error(`ffmpeg exit ${code}`)),
      );
    });
    await fs.promises.rename(tmpPath, filePath);
  } catch (error) {
    console.warn('Header remux skipped:', error instanceof Error ? error.message : error);
  } finally {
    remuxingPaths.delete(filePath);
  }
}

// Configuration handlers

// Apply runtime side effects for changed config keys (shortcut re-registration,
// detector on/off, service re-creation). Called from both the GUI save-config
// IPC and the agent-chat flow when set_config mutations land.
function applyConfigSideEffects(changed: Partial<AppConfig>): void {
  if (
    changed.knownWords !== undefined ||
    changed.aiProvider !== undefined ||
    changed.geminiApiKey !== undefined ||
    changed.geminiModel !== undefined ||
    changed.geminiFlashModel !== undefined ||
    changed.geminiThinkingLevel !== undefined ||
    changed.chatgptModel !== undefined ||
    changed.openaiApiKey !== undefined ||
    changed.openaiTranscriptionModel !== undefined ||
    changed.transcriptionProvider !== undefined ||
    changed.sonioxApiKey !== undefined
  ) {
    geminiService = createGeminiService();
    textRouteReplaced();
    liveTranscriptionService = null;
    agentService = null;
  }
  if (changed.globalShortcut !== undefined) {
    registerGlobalShortcut();
  }
  if (changed.meetingDetection !== undefined) {
    meetingDetector.setEnabled(changed.meetingDetection);
  }
  if (changed.displayDetection !== undefined) {
    displayDetector.setEnabled(changed.displayDetection);
  }
  if (changed.notionApiKey !== undefined || changed.notionDatabaseId !== undefined) {
    const apiKey = configService.getNotionApiKey();
    const databaseId = configService.getNotionDatabaseId();
    if (apiKey && databaseId) {
      notionService = new NotionService({ apiKey, databaseId });
    } else {
      // Credentials cleared (one or both blank) — drop the cached client so
      // the next upload doesn't reuse stale credentials targeting a different
      // workspace. The upload-to-notion handler re-checks config on a null
      // service and returns "Notion configuration not found".
      notionService = null;
    }
  }
  if (changed.slackWebhookUrl !== undefined) {
    slackService = null; // re-init lazily on next send
  }
  if (changed.crashReportingEnabled !== undefined) {
    setSentryEnabled(changed.crashReportingEnabled);
  }
  if (changed.googleDriveEnabled !== undefined || changed.googleOAuth !== undefined) {
    refreshGoogleSyncTimer();
  }
}

function getNotionService(): NotionService | null {
  if (notionService) return notionService;
  const notionApiKey = configService.getNotionApiKey();
  const notionDatabaseId = configService.getNotionDatabaseId();
  if (!notionApiKey || !notionDatabaseId) return null;
  notionService = new NotionService({
    apiKey: notionApiKey,
    databaseId: notionDatabaseId,
  });
  return notionService;
}

function getSlackService(): SlackService | null {
  if (slackService) return slackService;
  const url = configService.getSlackWebhookUrl();
  if (!url || !isLikelySlackWebhookUrl(url)) return null;
  slackService = new SlackService({ webhookUrl: url });
  return slackService;
}

// Defense in depth: a renderer-supplied transcriptionPath could otherwise be
// any path on disk and let an XSS-compromised renderer overwrite arbitrary
// summary.md files via updateTranscriptionStatus.
function isContainedTranscriptionPath(folderPath: string | undefined): folderPath is string {
  if (!folderPath) return false;
  const root = getTranscriptionsDir(app.getPath('userData'));
  const resolved = path.resolve(folderPath);
  return resolved === root || resolved.startsWith(root + path.sep);
}

// Validate + normalize the renderer's live-notes payload before it touches disk.
// Renderer state is untrusted (compromised content scripts, future agent flows)
// so this enforces shape + caps text length to keep summary.md/Notion sane.
const LIVE_NOTE_MAX_TEXT = 2000;
const LIVE_NOTE_MAX_COUNT = 500;
function sanitizeLiveNotes(raw: unknown): LiveNote[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: LiveNote[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const offsetMs = Number((item as { offsetMs?: unknown }).offsetMs);
    const text = (item as { text?: unknown }).text;
    if (!Number.isFinite(offsetMs)) continue;
    out.push({
      offsetMs: Math.max(0, Math.floor(offsetMs)),
      text: typeof text === 'string' ? text.slice(0, LIVE_NOTE_MAX_TEXT) : '',
    });
    if (out.length >= LIVE_NOTE_MAX_COUNT) break;
  }
  return out.length > 0 ? out : undefined;
}

// Tell the renderer the config has changed out-of-band so it can re-read and
// re-render its UI state (toggle checkboxes etc.). Used by the agent flow.
function broadcastConfigChanged(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('config-changed', configService.getAllConfig());
  }
}

ipcMain.handle('save-config', async (_, config: Partial<AppConfig>) => {
  try {
    configService.updateConfig(config);
    applyConfigSideEffects(config);

    return {
      success: true,
      configPath: app.getPath('userData'),
    };
  } catch (error) {
    console.error('Error saving config:', error);
    reportError(error, { operation: 'config.save', severity: 'error' });
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
});

ipcMain.handle('copy-mobile-settings', async (event) => {
  const win = mainWindow;
  if (
    backgroundTestMode ||
    !win ||
    win.isDestroyed() ||
    event.sender !== win.webContents ||
    event.senderFrame !== win.webContents.mainFrame
  )
    return 'failed';

  try {
    const settings = configService.readSavedMobileSettings();
    const labels = {
      geminiApiKey: 'Gemini API key',
      notionApiKey: 'Notion API key',
      notionDatabaseId: 'Notion database ID',
      slackWebhookUrl: 'Slack webhook',
    };
    const keys = (Object.keys(settings) as (keyof typeof labels)[]).map((key) => labels[key]);
    if (!keys.length) return 'empty';
    const { response } = await dialog.showMessageBox(win, {
      type: 'warning',
      buttons: ['Cancel', 'Copy'],
      defaultId: 0,
      cancelId: 0,
      message: 'Copy saved credentials for Listener.AI mobile?',
      detail: `Included: ${keys.join(', ')}.\n\nThe clipboard will contain unmasked values. Other apps, clipboard history and synced devices may retain them. Paste only into Listener.AI on a trusted device.`,
    });
    if (response !== 1 || win.isDestroyed() || win !== mainWindow) return 'cancelled';
    clipboard.writeText(JSON.stringify(settings));
    return 'copied';
  } catch {
    return 'failed';
  }
});

ipcMain.handle('get-config', async () => {
  return configService.getAllConfig();
});

// Sign in with ChatGPT. A second click aborts the in-flight attempt (the
// loopback port is dynamic, so the next attempt never races the old bind).
type PendingChatGPTLogin = {
  controller: AbortController;
  done: Promise<void>;
};
let pendingChatGPTLogin: PendingChatGPTLogin | null = null;

function chatGPTErrorResult(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return {
    success: false as const,
    error: message,
    ...(error instanceof ChatGPTAuthError ? { code: error.code } : {}),
  };
}

ipcMain.handle(
  'chatgpt-oauth-login',
  async (
    _,
    opts?: {
      newProfile?: boolean;
      /** Alias of `newProfile`. */
      addProfile?: boolean;
      profileId?: string;
      /** Only for the explicit "Enable ChatGPT plan" action (prompt=consent). */
      requestPlanConsent?: boolean;
    },
  ) => {
    while (pendingChatGPTLogin) {
      const prior = pendingChatGPTLogin;
      prior.controller.abort();
      await prior.done;
    }

    const controller = new AbortController();
    let resolveDone: () => void = () => {};
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    pendingChatGPTLogin = { controller, done };

    const sendProgress = (phase: 'browser-opened' | 'progress', message?: string) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('chatgpt-oauth-progress', { phase, message });
      }
    };

    try {
      const status = await getChatGPTAuth().signIn({
        openBrowser: async (url) => {
          await shell.openExternal(url);
          sendProgress('browser-opened');
        },
        onProgress: (message) => sendProgress('progress', message),
        signal: controller.signal,
        newProfile: opts?.newProfile === true || opts?.addProfile === true,
        profileId: typeof opts?.profileId === 'string' ? opts.profileId : undefined,
        requestPlanConsent: opts?.requestPlanConsent === true,
      });
      await refreshChatGPTStatus();
      broadcastConfigChanged();
      return { success: true as const, status, config: configService.getAllConfig() };
    } catch (error) {
      // Also cancelled when a sign-out of the same account stopped it.
      if (
        controller.signal.aborted ||
        (error instanceof ChatGPTAuthError && error.code === 'cancelled')
      ) {
        return { success: false as const, error: 'Sign-in cancelled.', cancelled: true as const };
      }
      console.error('ChatGPT sign-in failed:', error instanceof Error ? error.message : error);
      if (!isExpectedSignInOutcome(error)) {
        reportError(error, { operation: 'chatgpt.signIn', severity: 'error' });
      }
      return chatGPTErrorResult(error);
    } finally {
      if (pendingChatGPTLogin?.controller === controller) {
        pendingChatGPTLogin = null;
      }
      resolveDone();
    }
  },
);

ipcMain.handle('chatgpt-oauth-cancel', async () => {
  const prior = pendingChatGPTLogin;
  if (prior) {
    prior.controller.abort();
    await prior.done;
  }
  return { success: true };
});

// Stops a pending sign-in of the same account, clears the sign-in locally,
// then tries to revoke the refresh token (see ChatGPTAuth.signOut). `revoked:
// false` means OpenAI did not confirm; the renderer must say so.
ipcMain.handle('chatgpt-oauth-clear', async (_, profileId?: string) => {
  try {
    const result = await getChatGPTAuth().signOut(
      typeof profileId === 'string' ? profileId : undefined,
    );
    // Retired Codex tokens are dead weight once the user signs out.
    configService.clearLegacyCodexSignIn();
    await refreshChatGPTStatus();
    broadcastConfigChanged();
    return {
      success: true as const,
      ...result,
      status: configService.getChatGPTStatus(),
      config: configService.getAllConfig(),
    };
  } catch (error) {
    console.error('ChatGPT sign-out failed:', error instanceof Error ? error.message : error);
    reportError(error, { operation: 'chatgpt.signOut', severity: 'warning' });
    return chatGPTErrorResult(error);
  }
});

// The status is returned both nested (`status`) and flattened at the top
// level, so the result is also usable directly as an auth status.
ipcMain.handle('chatgpt-oauth-status', async () => {
  await refreshChatGPTStatus();
  const status = configService.getChatGPTStatus();
  return {
    success: true as const,
    ...status,
    status,
    legacyCodexConfigured: configService.hasLegacyCodexConfig(),
  };
});

ipcMain.handle('chatgpt-list-models', async (_, profileId?: string) => {
  try {
    const models = await getChatGPTAuth().listModels(
      typeof profileId === 'string' ? profileId : undefined,
    );
    return { success: true as const, models };
  } catch (error) {
    console.error('ChatGPT model list failed:', error instanceof Error ? error.message : error);
    reportError(error, { operation: 'chatgpt.listModels', severity: 'warning' });
    return chatGPTErrorResult(error);
  }
});

ipcMain.handle('chatgpt-list-profiles', async () => {
  try {
    return { success: true as const, profiles: await getChatGPTAuth().listProfiles() };
  } catch (error) {
    reportError(error, { operation: 'chatgpt.listProfiles', severity: 'warning' });
    return chatGPTErrorResult(error);
  }
});

// Switching accounts affects NEW work only: refreshChatGPTStatus rebuilds the
// services, and a job already running keeps the profile it bound to.
ipcMain.handle('chatgpt-select-profile', async (_, profileId: string) => {
  if (typeof profileId !== 'string' || !profileId) {
    return { success: false as const, error: 'A ChatGPT account id is required.' };
  }
  try {
    const status = await getChatGPTAuth().selectProfile(profileId);
    await refreshChatGPTStatus();
    broadcastConfigChanged();
    return { success: true as const, status, config: configService.getAllConfig() };
  } catch (error) {
    reportError(error, { operation: 'chatgpt.selectProfile', severity: 'warning' });
    return chatGPTErrorResult(error);
  }
});

ipcMain.handle('chatgpt-manage-usage', async () => {
  await shell.openExternal(CHATGPT_MANAGE_USAGE_URL);
  return { success: true as const };
});

// DEPRECATED Codex OAuth channels. The unofficial Codex transport is gone;
// these answer with the replacement instead of running it, so an older
// renderer build gets an actionable message rather than a missing handler.
const CODEX_REPLACED_MESSAGE =
  'Codex sign-in was replaced by Sign in with ChatGPT. Use "Continue with ChatGPT" in Settings.';
ipcMain.handle('codex-oauth-login', async () => ({
  success: false as const,
  error: CODEX_REPLACED_MESSAGE,
  deprecated: true as const,
}));
ipcMain.handle('codex-oauth-cancel', async () => ({ success: true }));
ipcMain.handle('codex-oauth-clear', async () => {
  configService.clearLegacyCodexSignIn();
  broadcastConfigChanged();
  return { success: true as const, config: configService.getAllConfig() };
});

ipcMain.handle('get-all-releases', async () => {
  console.log('Release list IPC: get-all-releases invoked');
  const results = await fetchAllReleases();
  console.log(`Release list IPC: fetched ${results.length} releases`);
  return results;
});

ipcMain.handle('update:get-state', async () => {
  return autoUpdaterService.getUpdateState();
});

ipcMain.handle('update:download', async () => {
  autoUpdaterService.downloadUpdate();
});

ipcMain.handle('update:install', async () => {
  autoUpdaterService.quitAndInstall();
});

// Dev-only: drive the badge state machine manually from DevTools.
ipcMain.handle('update:simulate', async (_, event: string, data?: any) => {
  autoUpdaterService.simulateUpdateEvent(event, data);
});

ipcMain.handle('check-config', async () => {
  syncChatGPTStatusForNewWork();
  return {
    hasConfig: configService.hasRequiredConfig(),
    hasAiAuth: configService.hasAiAuth(),
    // Separate gate: transcription can run on a backend with its own
    // credentials, so the renderer must check both before spending ffmpeg work.
    hasTranscriptionAuth: configService.hasTranscriptionAuth(),
    aiProvider: configService.getAiProvider(),
    // Null when the selection cannot run; `transcriptionProviderIssue` says why.
    transcriptionProvider: configService.getTranscriptionResolution().provider ?? null,
    transcriptionProviderIssue: configService.getTranscriptionResolution().message,
    chatgptStatus: configService.getChatGPTStatus(),
    missing: configService.getMissingConfigs(),
  };
});

// Global shortcut handlers
ipcMain.handle('validate-shortcut', async (_, shortcut: string) => {
  // Validation needs a real OS registration; background tests must not make one.
  if (backgroundTestMode) {
    return {
      valid: false,
      unavailable: true,
      error: 'Shortcut validation is unavailable in background test mode',
    };
  }
  try {
    // Temporarily register the shortcut to check if it's valid
    const isValid = globalShortcut.register(shortcut, () => {});
    if (isValid) {
      globalShortcut.unregister(shortcut);
    }
    // Re-register the current shortcut
    registerGlobalShortcut();
    return { valid: isValid };
  } catch (error) {
    return { valid: false, error: error instanceof Error ? error.message : 'Invalid shortcut' };
  }
});

ipcMain.handle('get-meeting-status', async () => {
  const meeting = meetingDetector.getActiveMeeting();
  return {
    enabled: configService.getMeetingDetection(),
    active: meetingDetector.isActive(),
    app: meeting?.app,
  };
});

ipcMain.handle('test-slack-webhook', async (_, webhookUrl?: string) => {
  try {
    const url = (webhookUrl ?? configService.getSlackWebhookUrl() ?? '').trim();
    if (!url) {
      return { success: false, error: 'Slack webhook URL is not provided' };
    }
    if (!isLikelySlackWebhookUrl(url)) {
      return {
        success: false,
        error: `URL must start with ${SLACK_WEBHOOK_PREFIX}`,
      };
    }
    const service = new SlackService({ webhookUrl: url });
    return await service.sendTestMessage();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { success: false, error: message };
  }
});

// Open external URL
ipcMain.handle('open-external', async (_, url: string) => {
  shell.openExternal(url);
});

// Metadata handlers
function savedNoteData(
  folderPath: string,
  transcription: NonNullable<Awaited<ReturnType<typeof readTranscription>>>,
  metadata: Record<string, any> = {},
) {
  const reportMetadata = { ...metadata };
  delete reportMetadata.liveHints;
  return {
    ...reportMetadata,
    transcriptionPath: folderPath,
    folderName: path.basename(folderPath),
    reportTitle: transcription.title,
    reportSuggestedTitle: transcription.suggestedTitle,
    generationId: transcription.generationId,
    transcript: transcription.transcript,
    summary: transcription.summary,
    keyPoints: transcription.keyPoints,
    actionItems: transcription.actionItems,
    summarySections: transcription.summarySections,
    actionItemGroups: transcription.actionItemGroups,
    customFields: reportCustomFields(transcription, metadata.customFields),
    emoji: transcription.emoji,
    liveNotes: transcription.liveNotes ?? metadata.liveNotes,
    highlights: transcription.highlights,
    notionPageUrl: transcription.notionPageUrl,
    supersededNotionPageUrl: transcription.supersededNotionPageUrl,
    slackSentAt: transcription.slackSentAt,
    slackError: transcription.slackError,
    cost: transcription.cost,
    transcriptCutoff: transcription.transcriptCutoff,
    transcriptCutoffMismatch: transcription.transcriptCutoffMismatch,
  };
}

ipcMain.handle('get-saved-note', async (_, folderPath: string) => {
  if (typeof folderPath !== 'string') {
    return { success: false, error: 'Invalid transcription path' };
  }
  try {
    const transcriptionsDir = getTranscriptionsDir(app.getPath('userData'));
    const root = await fs.promises.realpath(transcriptionsDir);
    const canonicalPath = await fs.promises.realpath(folderPath);
    if (path.dirname(canonicalPath) !== root) {
      return { success: false, error: 'Invalid transcription path' };
    }
    // Read and return the configured-root spelling so the meeting lock and the
    // lexical export/cutoff guards see the same path as sync and note writes.
    const notePath = path.join(transcriptionsDir, path.basename(canonicalPath));
    const transcription = await readTranscription(notePath, { includeLiveHints: true });
    if (!transcription) return { success: false, error: 'Saved note is unavailable' };
    return {
      success: true,
      data: { ...savedNoteData(notePath, transcription), liveHints: transcription.liveHints },
    };
  } catch (error) {
    reportError(error, { operation: 'note.get', severity: 'warning' });
    return { success: false, error: 'Unable to read saved note' };
  }
});

ipcMain.handle('get-metadata', async (_, filePath: string) => {
  try {
    const metadata = await metadataService.getMetadata(filePath);
    if (!metadata) return { success: true, data: null };

    // New format: read from transcription folder
    if (metadata.transcriptionPath) {
      const transcription = await readTranscription(metadata.transcriptionPath);
      if (transcription) {
        return {
          success: true,
          data: savedNoteData(metadata.transcriptionPath, transcription, metadata),
        };
      }
      console.warn('Transcription folder missing or unreadable:', metadata.transcriptionPath);
    }

    // Old format or missing folder fallback: inline data in metadata
    const reportMetadata = { ...metadata };
    delete reportMetadata.liveHints;
    return { success: true, data: reportMetadata };
  } catch (error) {
    reportError(error, { operation: 'metadata.get', severity: 'warning' });
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
});

ipcMain.handle('get-usage-summary', async (_, opts?: { month?: string }) => {
  try {
    const month = opts?.month?.trim() || currentMonthString();
    const range = monthRange(month);
    const summary: UsageSummaryResult = summarizeUsage(range);
    return { success: true, month, summary };
  } catch (error) {
    reportError(error, { operation: 'usage.summary', severity: 'warning' });
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
});

ipcMain.handle('save-metadata', async (_, filePath: string, metadata: any) => {
  try {
    await metadataService.saveMetadata(filePath, metadata);
    return { success: true };
  } catch (error) {
    reportError(error, { operation: 'metadata.save', severity: 'error' });
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
});

// Open recordings folder
ipcMain.handle('open-recordings-folder', async () => {
  const recordingsPath = path.join(app.getPath('userData'), 'recordings');

  // Ensure the directory exists
  if (!fs.existsSync(recordingsPath)) {
    fs.mkdirSync(recordingsPath, { recursive: true });
  }

  // Open the folder in the system file explorer
  shell.openPath(recordingsPath);
});

// Reveal a specific recording in Finder/Explorer. This gives the user a
// one-click path to native OS share tools (right-click -> Share -> AirDrop,
// Messages, Mail, KakaoTalk, etc.) without us having to integrate each target.
ipcMain.handle('show-in-finder', (_, filePath: string) => {
  if (!filePath) return { success: false, error: 'No file path provided' };
  try {
    shell.showItemInFolder(filePath);
    return { success: true };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
});

// Search past transcriptions
ipcMain.handle(
  'search-transcriptions',
  async (_, opts: { query: string; fields?: SearchField[]; limit?: number }) => {
    try {
      const query = (opts?.query ?? '').trim();
      if (!query) return { success: true, hits: [] };

      // Validate fields against the known whitelist; drop anything else. Unvalidated input
      // (e.g. a stringified 'title') would be passed to `new Set(...)` and silently match nothing.
      const requested = Array.isArray(opts.fields) ? opts.fields : [];
      const filtered = requested.filter((f): f is SearchField =>
        (ALL_FIELDS as readonly string[]).includes(f),
      );
      const fields = filtered.length > 0 ? filtered : ALL_FIELDS;
      const limit =
        Number.isFinite(opts.limit) && (opts.limit as number) >= 0 ? (opts.limit as number) : 20;
      const dataPath = app.getPath('userData');
      const raw = await searchTranscriptions(dataPath, { query, fields, limit });

      const hits = raw.map((h) => ({
        folderName: h.entry.folderName,
        folderPath: h.entry.folderPath,
        transcribedAt: h.entry.transcribedAt,
        title: h.data.title,
        audioFilePath: h.data.audioFilePath ?? '',
        score: h.score,
        matchedFields: h.matchedFields,
        snippet: h.snippet,
        snippetField: h.snippetField ?? null,
        data: {
          // The saved note behind the hit, so the modal treats it like one
          // opened from the recordings list: exports re-read it and a stale
          // cutoff fails closed instead of sending the full transcript.
          transcriptionPath: h.entry.folderPath,
          generationId: h.data.generationId ?? null,
          title: h.data.title,
          suggestedTitle: h.data.suggestedTitle,
          summary: h.data.summary,
          transcript: h.data.transcript,
          keyPoints: h.data.keyPoints ?? [],
          actionItems: h.data.actionItems ?? [],
          summarySections: h.data.summarySections ?? [],
          actionItemGroups: h.data.actionItemGroups ?? [],
          customFields: h.data.customFields ?? {},
          emoji: h.data.emoji,
          liveNotes: h.data.liveNotes,
          liveHints: h.data.liveHints,
          highlights: h.data.highlights,
          notionPageUrl: h.data.notionPageUrl,
          supersededNotionPageUrl: h.data.supersededNotionPageUrl,
          slackSentAt: h.data.slackSentAt,
          transcriptCutoff: h.data.transcriptCutoff,
          transcriptCutoffMismatch: h.data.transcriptCutoffMismatch,
        },
      }));

      return { success: true, hits };
    } catch (error) {
      reportError(error, { operation: 'search.transcriptions', severity: 'warning' });
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  },
);

// Get list of recordings
ipcMain.handle('get-recordings', async () => {
  try {
    const recordingsDir = path.join(app.getPath('userData'), 'recordings');

    // Notes can exist even when this device has never recorded audio.
    const files = fs.existsSync(recordingsDir) ? fs.readdirSync(recordingsDir) : [];

    // Filter for audio files and get their stats. Skip per-file races so one
    // deleted recording does not make the whole list fail.
    const recordings: Array<{
      filename: string;
      path: string;
      title: string;
      timestamp: string | undefined;
      size: number;
      createdAt: Date;
      modifiedAt: Date;
      // Same keys the transcription job registry matches on, so the renderer
      // can tie this row to a job started through another path spelling.
      aliases: string[];
      // Local copy removed to free space; the audio is in Google Drive.
      cloudOnly?: boolean;
      // Every linked note has an uploaded Drive copy (re-verified on removal).
      backedUp?: boolean;
      transcriptionPath?: string;
    }> = [];
    for (const file of files) {
      if (isTranscriptionTempFile(file)) continue;
      if (!isSupportedAudioExtension(path.extname(file))) continue;

      const filePath = path.join(recordingsDir, file);
      let stats: fs.Stats;
      try {
        stats = fs.statSync(filePath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw err;
      }

      // Extract title from filename (format: title_timestamp.ext)
      const nameWithoutExt = path.basename(file, path.extname(file));
      const parts = nameWithoutExt.split('_');
      const timestamp = parts.pop(); // Remove timestamp
      const title = parts.join('_') || 'Untitled';

      recordings.push({
        filename: file,
        path: filePath,
        title,
        timestamp,
        size: stats.size,
        createdAt: stats.birthtime,
        modifiedAt: stats.mtime,
        aliases: pathKeys(filePath),
      });
    }

    const dataPath = app.getPath('userData');
    let allNotes: Awaited<ReturnType<typeof listTranscriptions>> = [];
    try {
      allNotes = await listTranscriptions(dataPath, 0);
    } catch (error) {
      reportError(error, { operation: 'notes.list', severity: 'warning' });
    }

    // Local storage state: which recordings are backed up, and which linked
    // recordings now live only in Google Drive. A cloud-only recording keeps
    // its row (conventional cloud-file behavior) when its sidecar still links
    // the note; otherwise the note row says the audio is in Drive.
    const cloudNoteFolders = new Set<string>();
    try {
      const items = listAudioStorageItems(dataPath);
      const statusByPath = new Map(items.map((i) => [path.resolve(i.path), i]));
      for (const recording of recordings) {
        recording.backedUp = statusByPath.get(path.resolve(recording.path))?.status === 'uploaded';
      }
      const recordingsRoot = recordingsDirFor(dataPath);
      for (const item of items) {
        if (item.status !== 'cloud-only') continue;
        let shownAsRow = false;
        if (isManagedAudioPathLexical(recordingsRoot, item.path)) {
          const sidecar = await metadataService.getMetadata(item.path).catch(() => null);
          const linked = sidecar?.transcriptionPath
            ? item.meetings.find((m) => path.basename(sidecar.transcriptionPath as string) === m)
            : undefined;
          if (linked) {
            const note = allNotes.find((n) => n.folderName === linked);
            const file = path.basename(item.path);
            const parts = path.basename(file, path.extname(file)).split('_');
            const timestamp = parts.pop();
            const when = note ? new Date(note.transcribedAt) : new Date(0);
            recordings.push({
              filename: file,
              path: item.path,
              title: parts.join('_') || 'Untitled',
              timestamp,
              size: item.bytes,
              createdAt: when,
              modifiedAt: when,
              aliases: pathKeys(item.path),
              cloudOnly: true,
              transcriptionPath: sidecar!.transcriptionPath,
            });
            shownAsRow = true;
          }
        }
        if (!shownAsRow) for (const m of item.meetings) cloudNoteFolders.add(m);
      }
    } catch (error) {
      reportError(error, { operation: 'storage.list', severity: 'warning' });
    }

    recordings.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()); // Sort by newest first

    let notes: Array<
      Awaited<ReturnType<typeof unlinkedNotes>>[number] & { audioInCloud?: boolean }
    > = [];
    try {
      notes = (
        await unlinkedNotes({
          notes: allNotes,
          recordings,
          sidecarFor: (filePath) => metadataService.getMetadata(filePath),
        })
      ).map((note) => {
        const restored =
          !note.audioAvailable && resolveNoteAudioPath(dataPath, note.folderName, note.audioFile);
        return {
          ...note,
          audioAvailable: note.audioAvailable || !!restored,
          ...(cloudNoteFolders.has(note.folderName) && !restored ? { audioInCloud: true } : {}),
        };
      });
    } catch (error) {
      reportError(error, { operation: 'notes.list', severity: 'warning' });
    }
    return { success: true, recordings, notes };
  } catch (error) {
    console.error('Error getting recordings:', error);
    reportError(error, { operation: 'recordings.list', severity: 'warning' });
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
});

// Open system settings for microphone permissions
ipcMain.handle('open-microphone-settings', async () => {
  if (process.platform === 'darwin') {
    // Open System Preferences > Security & Privacy > Privacy > Microphone
    shell.openExternal(
      'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',
    );
  } else if (process.platform === 'win32') {
    // Open Windows Settings > Privacy > Microphone
    shell.openExternal('ms-settings:privacy-microphone');
  }
  // For Linux, there's no standard way to open microphone settings
});

// Open macOS Screen Recording settings. macOS caches screen-recording permission at
// process launch, so the app must be fully relaunched after the user toggles it on.
ipcMain.handle('open-screen-recording-settings', async () => {
  if (process.platform === 'darwin') {
    shell.openExternal(
      'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
    );
  }
});

// Native macOS system-audio capture. PCM chunks are streamed to the renderer as
// raw ArrayBuffers via webContents.send; the renderer pushes them into an
// AudioWorklet that feeds the Web Audio mix.
ipcMain.handle('system-audio-start', async (event) => {
  const result = await systemAudioService.start({
    onChunk: (chunk) => {
      if (!event.sender.isDestroyed()) {
        // structuredClone of Buffer through IPC is expensive; send the raw
        // Uint8Array view which becomes an ArrayBuffer on the renderer side.
        event.sender.send(
          'system-audio-chunk',
          new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength),
        );
      }
    },
    onError: (err) => {
      reportError(err, { operation: 'systemAudio.start', severity: 'warning' });
      if (!event.sender.isDestroyed()) {
        event.sender.send('system-audio-error', { message: err.message });
      }
    },
  });
  if (result.ok) return { success: true, format: SYSTEM_AUDIO_FORMAT };
  if (result.reason === 'error') {
    reportError(new Error(result.message ?? 'System audio start failed'), {
      operation: 'systemAudio.start',
      severity: 'warning',
      extra: { reason: result.reason },
    });
  }
  return { success: false, reason: result.reason, message: result.message };
});

ipcMain.handle('system-audio-stop', async () => {
  await systemAudioService.stop();
  return { success: true };
});

ipcMain.handle('live-session-start', async (_, opts?: { title?: string; translate?: boolean }) => {
  try {
    const translate = opts?.translate !== false;
    // Without streaming credentials the session is chunked captions: snippets
    // on the batch STT backend (ChatGPT itself carries no audio), plus the
    // text provider only to translate them. The issue check also refreshes
    // the ChatGPT status, so a CLI sign-in or sign-out counts.
    const chunkedIssue = chunkedLiveCaptionsIssue(translate);
    if (!configService.hasStreamingLiveSttAuth() && chunkedIssue) {
      return {
        success: false,
        error: `Live transcription auth is not configured, and fallback is unavailable: ${chunkedIssue}`,
      };
    }
    // Main hands capture to the hidden host; the visible result carries no
    // realtime client secret.
    const session = await liveCaptureRouter.start({
      title: typeof opts?.title === 'string' ? opts.title : undefined,
      translate,
    });
    return { success: true, session };
  } catch (error) {
    console.error('live-session-start failed:', error);
    // An ended-while-starting session (stopped or its host lost) is expected.
    if (
      !(error instanceof LiveChunkedCaptionsUnavailableError) &&
      !(error instanceof LiveSessionEndedError) &&
      !(error instanceof LiveCaptureUnavailableError)
    ) {
      reportError(error, { operation: 'liveSession.start', severity: 'error' });
    }
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
});

// Live-caption transport below comes from the hidden capture host only: it
// owns the PCM tap, the OpenAI Realtime peer and the chunked uploads.
ipcMain.handle(
  'live-session-realtime-failed',
  async (event, opts?: { sessionId?: string; error?: string }) => {
    try {
      if (!captureHost.owns(event.sender)) return { success: false, error: 'Not the capture host' };
      if (!opts?.sessionId) return { success: false, error: 'Missing live session id.' };
      const session = await liveSessionService.fallbackFromRealtime({
        sessionId: opts.sessionId,
        error: typeof opts.error === 'string' ? opts.error : undefined,
      });
      return { success: true, session };
    } catch (error) {
      console.error('live-session-realtime-failed failed:', error);
      if (
        !(error instanceof LiveChunkedCaptionsUnavailableError) &&
        !(error instanceof LiveSessionEndedError)
      ) {
        reportError(error, { operation: 'liveSession.realtimeFallback', severity: 'warning' });
      }
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  },
);

ipcMain.handle(
  'live-session-process-chunk',
  async (
    event,
    opts?: {
      sessionId?: string;
      audioData?: ArrayBuffer | Uint8Array;
      mimeType?: string;
      offsetMs?: number;
      durationMs?: number;
      translate?: boolean;
    },
  ) => {
    try {
      if (!captureHost.owns(event.sender)) return { success: false, error: 'Not the capture host' };
      if (!opts?.sessionId || !opts.audioData) {
        return { success: false, error: 'Missing live session audio payload.' };
      }
      const segment = await liveSessionService.processAudioChunk({
        sessionId: opts.sessionId,
        audioData: opts.audioData,
        mimeType: typeof opts.mimeType === 'string' ? opts.mimeType : 'audio/webm',
        offsetMs: Number.isFinite(opts.offsetMs) ? Number(opts.offsetMs) : 0,
        durationMs: Number.isFinite(opts.durationMs) ? Number(opts.durationMs) : 0,
        translate: opts.translate !== false,
      });
      return { success: true, segment, snapshot: liveSessionService.snapshot() };
    } catch (error) {
      console.error('live-session-process-chunk failed:', error);
      reportError(error, {
        operation: 'liveSession.processChunk',
        severity: 'warning',
        throttleMs: CHUNK_ERROR_REPORT_THROTTLE_MS,
      });
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  },
);

ipcMain.on(
  'live-session-interim',
  (
    event,
    opts?: {
      sessionId?: string;
      text?: string;
      translation?: boolean;
      offsetMs?: number;
    },
  ) => {
    try {
      if (!captureHost.owns(event.sender)) return;
      if (!opts?.sessionId || typeof opts.text !== 'string') return;
      liveSessionService.receiveInterim({
        sessionId: opts.sessionId,
        text: opts.text,
        translation: opts.translation === true,
        offsetMs: Number.isFinite(opts.offsetMs) ? Number(opts.offsetMs) : undefined,
      });
    } catch (error) {
      console.error('live-session-interim failed:', error);
    }
  },
);

ipcMain.handle(
  'live-session-final',
  (
    event,
    opts?: {
      sessionId?: string;
      text?: string;
      offsetMs?: number;
      durationMs?: number;
      translation?: string;
      sourceMissing?: boolean;
    },
  ) => {
    try {
      if (!captureHost.owns(event.sender)) return { success: false, error: 'Not the capture host' };
      if (!opts?.sessionId || typeof opts.text !== 'string') {
        return { success: false, error: 'Missing live transcript payload.' };
      }
      liveSessionService.receiveFinalTranscript({
        sessionId: opts.sessionId,
        text: opts.text,
        offsetMs: Number.isFinite(opts.offsetMs) ? Number(opts.offsetMs) : undefined,
        durationMs: Number.isFinite(opts.durationMs) ? Number(opts.durationMs) : undefined,
        translation: typeof opts.translation === 'string' ? opts.translation : undefined,
        sourceMissing: opts.sourceMissing === true,
      });
      return { success: true };
    } catch (error) {
      console.error('live-session-final failed:', error);
      reportError(error, { operation: 'liveSession.final', severity: 'warning' });
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  },
);

ipcMain.on(
  'live-session-pcm-chunk',
  (
    event,
    opts?: {
      sessionId?: string;
      audioData?: ArrayBuffer | Uint8Array;
      sampleRate?: number;
      channelCount?: number;
      offsetMs?: number;
      durationMs?: number;
      sequence?: number;
    },
  ) => {
    try {
      if (!captureHost.owns(event.sender)) return;
      if (!opts?.sessionId || !opts.audioData) return;
      liveSessionService.appendPcm({
        sessionId: opts.sessionId,
        audioData: opts.audioData,
        sampleRate: Number.isFinite(opts.sampleRate) ? Number(opts.sampleRate) : 48_000,
        channelCount: Number.isFinite(opts.channelCount) ? Number(opts.channelCount) : 1,
        offsetMs: Number.isFinite(opts.offsetMs) ? Number(opts.offsetMs) : 0,
        durationMs: Number.isFinite(opts.durationMs) ? Number(opts.durationMs) : 0,
        sequence: Number.isFinite(opts.sequence) ? Number(opts.sequence) : 0,
      });
    } catch (error) {
      console.error('live-session-pcm-chunk failed:', error);
      reportError(error, {
        operation: 'liveSession.pcmChunk',
        severity: 'warning',
        throttleMs: CHUNK_ERROR_REPORT_THROTTLE_MS,
      });
    }
  },
);

ipcMain.handle('live-session-stop', async (_, sessionId?: string) => {
  try {
    if (!sessionId) return { success: false, error: 'Missing live session id.' };
    // The host flushes its capture tail before the provider closes.
    return { success: true, snapshot: await liveCaptureRouter.stop(sessionId) };
  } catch (error) {
    console.error('live-session-stop failed:', error);
    reportError(error, { operation: 'liveSession.stop', severity: 'warning' });
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
});

ipcMain.handle('live-session-begin-stop', async (_, sessionId?: string) => {
  if (typeof sessionId !== 'string' || !sessionId) {
    return { success: false, error: 'Missing live session id.' };
  }
  // A session that is already gone has nothing to fence.
  liveSessionService.beginStop(sessionId);
  return { success: true };
});

ipcMain.handle('live-session-snapshot', async () => ({
  success: true,
  snapshot: liveSessionService.snapshot(),
}));

ipcMain.handle(
  'live-session-set-translate',
  async (_, opts?: { sessionId?: string; translate?: boolean }) => {
    try {
      if (!opts?.sessionId) return { success: false, error: 'Missing live session id.' };
      return {
        success: true,
        snapshot: liveCaptureRouter.setTranslate(opts.sessionId, opts.translate !== false),
      };
    } catch (error) {
      console.error('live-session-set-translate failed:', error);
      reportError(error, { operation: 'liveSession.setTranslate', severity: 'warning' });
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  },
);

ipcMain.handle(
  'live-session-ask',
  async (
    _event,
    opts?: { sessionId?: string; question?: string; history?: AgentChatMessage[] },
  ): Promise<{ success: true; result: AgentRunResult } | { success: false; error: string }> => {
    try {
      if (!opts?.sessionId) return { success: false, error: 'Missing live session id.' };
      const result = await liveSessionService.ask({
        sessionId: opts.sessionId,
        question: opts.question ?? '',
        history: Array.isArray(opts.history) ? opts.history : [],
      });
      return { success: true, result };
    } catch (error) {
      console.error('live-session-ask failed:', error);
      reportError(error, { operation: 'liveSession.ask', severity: 'error' });
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  },
);

// Agent chat: blocks until the agent produces a final answer. During the run the
// main process may ask the renderer to confirm a config change via the
// 'agent-confirm-request' event; the renderer answers with 'agent-confirm-response'.
ipcMain.handle(
  'agent-chat',
  async (
    _event,
    opts: { question: string; history?: AgentChatMessage[]; scope: AgentScope },
  ): Promise<
    | { success: true; result: AgentRunResult }
    | {
        success: false;
        error: string;
        errorType?: 'chatgpt';
        errorCode?: string;
        manageUsageUrl?: string;
      }
  > => {
    try {
      const agent = getAgentService();
      if (!agent) {
        return { success: false, error: formatAiCredentialsError() };
      }
      const question = (opts?.question ?? '').trim();
      if (!question) return { success: false, error: 'Empty question.' };

      const scope: AgentScope =
        opts?.scope?.kind === 'single' && typeof opts.scope.folderName === 'string'
          ? { kind: 'single', folderName: opts.scope.folderName }
          : { kind: 'all' };

      const confirm = async (proposal: ConfigProposal): Promise<boolean> => {
        if (!mainWindow || mainWindow.isDestroyed()) return false;
        const id = `cfm_${++confirmIdCounter}`;
        const approval = new Promise<boolean>((resolve) => {
          pendingConfirms.set(id, resolve);
        });
        mainWindow.webContents.send('agent-confirm-request', { id, proposal });
        return approval;
      };

      const result = await agent.run({
        question,
        history: Array.isArray(opts?.history) ? opts.history : [],
        scope,
        confirm,
      });

      // The agent only mutates via set_config; replay each applied write into the
      // runtime side-effect pipeline so shortcut/detector state matches the disk
      // config, then push a 'config-changed' event so the renderer can re-render
      // its toggle checkboxes without waiting for a full reload.
      if (result.appliedActions.length > 0) {
        const changed: Partial<AppConfig> = {};
        for (const action of result.appliedActions) {
          if (action.type === 'setConfig') {
            (changed as Record<string, unknown>)[action.key] = action.value;
          }
        }
        applyConfigSideEffects(changed);
        broadcastConfigChanged();
      }

      return { success: true, result };
    } catch (error) {
      // ChatGPT plan states (signed out mid-chat, usage limit, ...) carry
      // their own actionable copy and code; they are user states, not bugs.
      if (error instanceof ChatGPTInferenceError || error instanceof ChatGPTBindingError) {
        if (error instanceof ChatGPTInferenceError && error.code === 'failed') {
          reportError(error, { operation: 'agent.chat', severity: 'error' });
        }
        return {
          success: false,
          error: error.userMessage,
          errorType: 'chatgpt',
          errorCode: error.code,
          ...(error instanceof ChatGPTInferenceError && error.manageUsageUrl
            ? { manageUsageUrl: error.manageUsageUrl }
            : {}),
        };
      }
      console.error('agent-chat failed:', error);
      reportError(error, { operation: 'agent.chat', severity: 'error' });
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  },
);

ipcMain.handle('agent-confirm-response', async (_, payload: { id: string; approved: boolean }) => {
  const resolver = pendingConfirms.get(payload.id);
  if (resolver) {
    pendingConfirms.delete(payload.id);
    resolver(!!payload.approved);
  }
  return { success: true };
});

// Renderer-triggered bail-out: if the user clicks "Stop" on a pending chat
// bubble while a set_config confirm is outstanding, reject it so the awaiting
// agent call unwinds and the input unlocks. No-op when nothing is pending.
ipcMain.handle('agent-cancel-pending', async () => {
  rejectAllPendingConfirms();
  return { success: true };
});

fileHandlerService.registerHandlers();
