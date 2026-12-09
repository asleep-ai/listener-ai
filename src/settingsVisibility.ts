// Which credentials the Settings window shows, and what each one is used for.
//
// Pure and renderer-shared (like configDiff.ts): Settings calls it with the
// three provider choices so a credential is never hidden while a different
// feature still depends on it -- e.g. a Gemini key that powers Gemini
// Live or file transcription while summaries run on the ChatGPT plan. Not
// shipped to npm.

import {
  type AiProvider,
  type LEGACY_CODEX_PROVIDER,
  type LiveSttProvider,
  type TranscriptionProvider,
  resolveBatchSttProvider,
} from './aiProvider';

export type CredentialUse = 'summaries' | 'transcription' | 'live captions' | 'live fallback';

export type ProviderChoices = {
  aiProvider: AiProvider;
  /** A stored retired `codex` value transcribes nothing until replaced. */
  transcriptionProvider: TranscriptionProvider | typeof LEGACY_CODEX_PROVIDER;
  liveSttProvider: LiveSttProvider;
};

export type CredentialUsage = {
  gemini: CredentialUse[];
  chatgpt: CredentialUse[];
  openai: CredentialUse[];
  soniox: CredentialUse[];
};

/**
 * Lists, per credential, the features the current choices route through it.
 * Mirrors the runtime: batch `auto` follows `aiProvider` only under Gemini and
 * transcribes nothing under ChatGPT (sign-in cannot carry audio), as does a
 * retired `codex` value; live `auto` prefers an OpenAI key and then Gemini
 * Live, and with neither falls back to 12s chunks; explicit OpenAI and Soniox
 * live providers fall back to Gemini Live only (the start-failure fallback
 * drops the OpenAI key); 12s chunks go through the resolved batch backend.
 */
export function credentialUsage(choices: ProviderChoices): CredentialUsage {
  const usage: CredentialUsage = { gemini: [], chatgpt: [], openai: [], soniox: [] };
  const resolved = resolveBatchSttProvider(choices.transcriptionProvider, choices.aiProvider);
  const batch = resolved.provider;
  usage[choices.aiProvider].push('summaries');
  if (batch) usage[batch].push('transcription');
  switch (choices.liveSttProvider) {
    case 'auto':
      usage.openai.push('live captions');
      usage.gemini.push('live captions');
      // Without a streaming key, captions run as 12s chunks on the batch
      // backend. A Gemini backend is already listed for live captions above.
      if (batch && batch !== 'gemini') usage[batch].push('live fallback');
      break;
    case 'gemini':
      usage.gemini.push('live captions');
      break;
    case 'openai':
      usage.openai.push('live captions');
      usage.gemini.push('live fallback');
      break;
    case 'soniox':
      usage.soniox.push('live captions');
      usage.gemini.push('live fallback');
      break;
    case 'chunked':
      // Each chunk goes through the batch backend (transcribeLiveSnippet);
      // translation then runs on aiProvider, already listed for summaries.
      if (batch) usage[batch].push('live captions');
      break;
  }
  return usage;
}

export type Credential = keyof CredentialUsage;

/** Where a credential can be shown: next to the feature that uses it. */
export type CredentialSlot = 'summary' | 'transcription' | 'live';

/** A later feature that uses a credential already shown in `home`. */
export type CredentialReference = {
  credential: Credential;
  slot: CredentialSlot;
  home: CredentialSlot;
};

export type CredentialPlacement = {
  /** The slot that shows the credential's input, or null when nothing uses it. */
  home: Record<Credential, CredentialSlot | null>;
  /** Notes pointing later features at the input, in slot then credential order. */
  references: CredentialReference[];
};

/** Settings order of the slots: Summary, then Recorded files, then Live captions. */
export const CREDENTIAL_SLOTS: readonly CredentialSlot[] = ['summary', 'transcription', 'live'];

/**
 * Order of credentials inside one slot. Live Auto tries an OpenAI key before
 * Gemini Live, so OpenAI comes first.
 */
export const CREDENTIALS: readonly Credential[] = ['openai', 'soniox', 'gemini', 'chatgpt'];

/** Where a credential goes when it must be shown although nothing uses it. */
export const CREDENTIAL_FALLBACK_SLOT: Record<Credential, CredentialSlot> = {
  gemini: 'summary',
  chatgpt: 'summary',
  openai: 'transcription',
  soniox: 'transcription',
};

function slotForUse(use: CredentialUse): CredentialSlot {
  switch (use) {
    case 'summaries':
      return 'summary';
    case 'transcription':
      return 'transcription';
    case 'live captions':
    case 'live fallback':
      return 'live';
  }
}

/**
 * Each credential's input is shown once, beside the first feature that uses
 * it (summary, then recorded-file transcription, then live captions,
 * including live fallback). Every later feature that uses it gets a reference
 * note instead of a second input. Unused credentials have no home.
 */
export function credentialPlacement(choices: ProviderChoices): CredentialPlacement {
  const usage = credentialUsage(choices);
  const home = { gemini: null, chatgpt: null, openai: null, soniox: null } as Record<
    Credential,
    CredentialSlot | null
  >;
  const slotsByCredential = new Map<Credential, CredentialSlot[]>();
  for (const credential of CREDENTIALS) {
    const used = new Set(usage[credential].map(slotForUse));
    const slots = CREDENTIAL_SLOTS.filter((slot) => used.has(slot));
    slotsByCredential.set(credential, slots);
    home[credential] = slots[0] ?? null;
  }
  const references: CredentialReference[] = [];
  for (const slot of CREDENTIAL_SLOTS) {
    for (const credential of CREDENTIALS) {
      const slots = slotsByCredential.get(credential) ?? [];
      if (slots[0] !== undefined && slots[0] !== slot && slots.includes(slot)) {
        references.push({ credential, slot, home: slots[0] });
      }
    }
  }
  return { home, references };
}

/** Gemini and ChatGPT sections are shown only while something uses them. */
export function visibleProviderSections(choices: ProviderChoices): {
  gemini: boolean;
  chatgpt: boolean;
} {
  const usage = credentialUsage(choices);
  return { gemini: usage.gemini.length > 0, chatgpt: usage.chatgpt.length > 0 };
}

/** One sentence for the section's "Used for" line. */
export function describeCredentialUse(uses: readonly CredentialUse[]): string {
  if (uses.length === 0) return 'Not used by your current choices.';
  const labels = [...new Set(uses.map(useLabel))];
  const joined =
    labels.length === 1
      ? labels[0]
      : `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}`;
  return `Used for ${joined}.`;
}

function useLabel(use: CredentialUse): string {
  switch (use) {
    case 'summaries':
      return 'summaries and Ask Listener';
    case 'transcription':
      return 'transcribing recordings';
    case 'live captions':
      return 'live captions';
    case 'live fallback':
      return 'live captions when the chosen live provider is unavailable';
  }
}
