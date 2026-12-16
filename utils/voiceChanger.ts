import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import type { WAMessage, WASocket } from '@whiskeysockets/baileys';
import ffmpegStatic from 'ffmpeg-static';
import { pacedSendMessage } from './actionPacer.ts';
import {
  convertAudioPartsToWhatsAppVoice,
  isFfmpegAvailable,
  splitTtsChunks,
} from './mediaHelper.ts';
import { isGroqConfigured, transcribeAudioWithGroqWhisper } from './groqService.ts';
import {
  DEFAULT_SINGLE_ELEVENLABS_VOICE_ID,
  DEPRECATED_LEGACY_VOICE_IDS,
  vipStore,
} from './vipStore.ts';
import { logger } from './logger.ts';

const execFileAsync = promisify(execFile);

const MAX_VOICE_INPUT_BYTES = 15 * 1024 * 1024; // 15 MB safety cap
const GENERATED_MSG_TTL_MS = 15 * 60 * 1000;

const generatedVoiceMsgIds = new Map<string, number>();
const convertedSourceMsgIds = new Map<string, number>();
const activeVoiceMsgLocks = new Set<string>();
const oneShotVoiceTriggers = new Map<string, { preset?: string; expiresAt: number }>();

const ONE_SHOT_TTL_MS = 3 * 60 * 1000;

export interface FemaleVoicePreset {
  id: string;
  characterName: string;
  label: string;
  description: string;
  elevenLabsId: string;
  isVideoStyle?: boolean;
}

export const DEFAULT_PREMADE_ELEVENLABS_VOICE_ID = 'EXAVITQu4vr4xnSDxMaL';
export const DEFAULT_ELEVENLABS_VOICE_ID = DEFAULT_SINGLE_ELEVENLABS_VOICE_ID;

export const VIDEO_STYLE_VOICE_IDS = new Set([
  'cgSgspJ2msm6clMCkdW9', // Zoya / Jessica (bright cheerful young girl — allowed premade)
  'FGY2WhTYpPnrIDTdsKH5', // Mimi / Laura (sweet expressive young female — allowed premade)
  'jBpfuIE2acCO8z3wKNLl', // Legacy Gigi alias
  'zrHiDhphv9ZnVXBqCLjz', // Legacy Mimi alias
]);

const BLOCKED_LIBRARY_VOICE_FALLBACK_MAP: Record<string, string> = {
  jBpfuIE2acCO8z3wKNLl: 'cgSgspJ2msm6clMCkdW9',
  zrHiDhphv9ZnVXBqCLjz: 'FGY2WhTYpPnrIDTdsKH5',
  hO2yZ8lxM3axUxL8OeKX: DEFAULT_PREMADE_ELEVENLABS_VOICE_ID,
};

export function resolvePremadeFallbackVoiceId(failedVoiceId?: string | null): string {
  const clean = String(failedVoiceId || '').trim();
  if (clean && BLOCKED_LIBRARY_VOICE_FALLBACK_MAP[clean]) {
    return BLOCKED_LIBRARY_VOICE_FALLBACK_MAP[clean];
  }
  return DEFAULT_PREMADE_ELEVENLABS_VOICE_ID;
}

export const FEMALE_VOICE_PRESETS: FemaleVoicePreset[] = [
  {
    id: 'default_female',
    characterName: 'Urdu Female (Default)',
    label: 'Urdu Female (Clear Natural Professional Voice)',
    description: 'Configured ElevenLabs Voice ID (auto-falls back to premade female on free plans)',
    elevenLabsId: 'hO2yZ8lxM3axUxL8OeKX',
  },
  {
    id: 'zoya',
    characterName: 'Zoya / Jessica',
    label: 'Zoya / Jessica (Cute Playful Girl — Video Style)',
    description: 'Bright, bubbly, expressive young girl voice (Free & Paid ElevenLabs)',
    elevenLabsId: 'cgSgspJ2msm6clMCkdW9',
    isVideoStyle: true,
  },
  {
    id: 'mimi',
    characterName: 'Mimi / Laura',
    label: 'Mimi / Laura (Sweet Expressive Young Girl)',
    description: 'Lively, sweet expressive young female voice (Free & Paid ElevenLabs)',
    elevenLabsId: 'FGY2WhTYpPnrIDTdsKH5',
    isVideoStyle: true,
  },
  {
    id: 'aria',
    characterName: 'Aria / Sarah',
    label: 'Aria / Sarah (Natural Warm Female)',
    description: 'Realistic warm expressive young woman voice',
    elevenLabsId: 'EXAVITQu4vr4xnSDxMaL',
  },
  {
    id: 'rachel',
    characterName: 'Alice',
    label: 'Alice (Clear Studio Female)',
    description: 'Smooth clear realistic female voice',
    elevenLabsId: 'Xb7hH8MSUJpSbSDYk0k2',
  },
  {
    id: 'bella',
    characterName: 'Bella',
    label: 'Bella (Soft Expressive Female)',
    description: 'Soft affectionate warm female timbre',
    elevenLabsId: 'hpp4J3VqNfWAUOO0d1Us',
  },
  {
    id: 'urdu',
    characterName: 'Hira / Lily',
    label: 'Hira / Lily (Pakistani Female / Urdu & English)',
    description: 'Natural expressive fluency in Urdu, Roman Urdu & English',
    elevenLabsId: 'pFZP5JQG7iQjIQuC4Bku',
  },
  {
    id: 'soft',
    characterName: 'Matilda',
    label: 'Matilda (Calm Soft-Spoken Female)',
    description: 'Calm, soothing, gentle female voice',
    elevenLabsId: 'XrExE9yKIg1WjnnlVkGX',
  },
];

export function isValidElevenLabsVoiceId(raw?: string | null): raw is string {
  const clean = String(raw || '').trim();
  return Boolean(
    clean &&
      clean !== 'YOUR_VOICE_ID' &&
      !clean.startsWith('MY_') &&
      /^[A-Za-z0-9_-]{10,60}$/.test(clean)
  );
}

export function resolveActiveElevenLabsVoiceId(): string {
  const dbVoiceId = vipStore.getRuntimeApiKeys().elevenLabsVoiceId;
  if (isValidElevenLabsVoiceId(dbVoiceId)) {
    return dbVoiceId.trim();
  }
  const envCandidates = [
    process.env.ELEVENLABS_VOICE_ID,
    process.env.ELEVENLABS_FEMALE_VOICE_ID,
  ];
  for (const raw of envCandidates) {
    if (isValidElevenLabsVoiceId(raw) && !DEPRECATED_LEGACY_VOICE_IDS.has(raw.trim())) {
      return raw.trim();
    }
  }
  return DEFAULT_ELEVENLABS_VOICE_ID;
}

export type VoiceDiagnosticStatus =
  | 'untested'
  | 'ok'
  | 'paid_plan_required'
  | 'voice_not_found'
  | 'invalid_key'
  | 'quota_or_rate_limit'
  | 'missing_key'
  | 'error';

export interface VoiceDiagnosticState {
  status: VoiceDiagnosticStatus;
  requestedVoiceId: string;
  actualVoiceId: string;
  actualProvider: 'elevenlabs' | 'google_tts' | null;
  fallbackTriggered: boolean;
  httpStatus: number | null;
  message: string;
  voiceName?: string;
  checkedAt: string | null;
}

let lastVoiceDiagnostic: VoiceDiagnosticState = {
  status: 'untested',
  requestedVoiceId: DEFAULT_ELEVENLABS_VOICE_ID,
  actualVoiceId: DEFAULT_ELEVENLABS_VOICE_ID,
  actualProvider: null,
  fallbackTriggered: false,
  httpStatus: null,
  message: 'Configured Voice ID has not been tested yet.',
  checkedAt: null,
};

export function getLastVoiceDiagnostic(): VoiceDiagnosticState {
  const activeVoiceId = resolveActiveElevenLabsVoiceId();
  if (
    lastVoiceDiagnostic.status === 'untested' ||
    lastVoiceDiagnostic.requestedVoiceId !== activeVoiceId
  ) {
    return {
      status: 'untested',
      requestedVoiceId: activeVoiceId,
      actualVoiceId: activeVoiceId,
      actualProvider: null,
      fallbackTriggered: false,
      httpStatus: null,
      message: `Voice ID ${activeVoiceId} switched live — ready for verification or voice reply.`,
      checkedAt: null,
    };
  }
  return { ...lastVoiceDiagnostic };
}

export function resetVoiceDiagnosticState(voiceId?: string): void {
  const target = (voiceId || resolveActiveElevenLabsVoiceId()).trim();
  lastVoiceDiagnostic = {
    status: 'untested',
    requestedVoiceId: target,
    actualVoiceId: target,
    actualProvider: null,
    fallbackTriggered: false,
    httpStatus: null,
    message: `Voice ID ${target} updated live.`,
    checkedAt: null,
  };
}

export function recordVoiceDiagnostic(next: Omit<VoiceDiagnosticState, 'checkedAt'>): VoiceDiagnosticState {
  lastVoiceDiagnostic = {
    ...next,
    checkedAt: new Date().toISOString(),
  };
  return { ...lastVoiceDiagnostic };
}

interface ElevenLabsVoiceProfileCacheEntry {
  voiceName?: string;
  stability?: number;
  similarity_boost?: number;
  style?: number;
  use_speaker_boost?: boolean;
  fetchedAt: number;
}

const voiceProfileCache = new Map<string, ElevenLabsVoiceProfileCacheEntry>();

export async function fetchElevenLabsNativeVoiceSettings(
  voiceId: string,
  apiKey: string
): Promise<ElevenLabsVoiceProfileCacheEntry | null> {
  const cached = voiceProfileCache.get(voiceId);
  if (cached && Date.now() - cached.fetchedAt < 10 * 60 * 1000) {
    return cached;
  }
  try {
    const res = await fetch(`https://api.elevenlabs.io/v1/voices/${encodeURIComponent(voiceId)}`, {
      headers: { 'xi-api-key': apiKey },
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) {
      const entry: ElevenLabsVoiceProfileCacheEntry = { fetchedAt: Date.now() };
      voiceProfileCache.set(voiceId, entry);
      return null;
    }
    const data = (await res.json()) as {
      name?: string;
      settings?: {
        stability?: number;
        similarity_boost?: number;
        style?: number;
        use_speaker_boost?: boolean;
      };
    };
    const entry: ElevenLabsVoiceProfileCacheEntry = {
      voiceName: typeof data.name === 'string' ? data.name : undefined,
      stability: typeof data.settings?.stability === 'number' ? data.settings.stability : undefined,
      similarity_boost:
        typeof data.settings?.similarity_boost === 'number' ? data.settings.similarity_boost : undefined,
      style: typeof data.settings?.style === 'number' ? data.settings.style : undefined,
      use_speaker_boost:
        typeof data.settings?.use_speaker_boost === 'boolean'
          ? data.settings.use_speaker_boost
          : undefined,
      fetchedAt: Date.now(),
    };
    voiceProfileCache.set(voiceId, entry);
    return entry;
  } catch {
    return null;
  }
}

export function buildSpeakerLockedVoiceSettings(
  native?: ElevenLabsVoiceProfileCacheEntry | null,
  voiceId?: string
) {
  if (voiceId && VIDEO_STYLE_VOICE_IDS.has(voiceId)) {
    return {
      stability: 0.36,
      similarity_boost: 0.88,
      style: 0.42,
      use_speaker_boost: native?.use_speaker_boost ?? true,
    };
  }
  return {
    stability:
      typeof native?.stability === 'number'
        ? Math.max(0.35, Math.min(0.75, native.stability))
        : 0.5,
    similarity_boost:
      typeof native?.similarity_boost === 'number'
        ? Math.max(0.92, Math.min(1, native.similarity_boost))
        : 0.95,
    style: 0,
    use_speaker_boost: native?.use_speaker_boost ?? true,
  };
}

export function classifyElevenLabsHttpError(
  httpStatus: number,
  rawBody: string,
  voiceId: string
): {
  status: VoiceDiagnosticStatus;
  message: string;
} {
  let detailMsg = '';
  let detailCode = '';
  try {
    const parsed = JSON.parse(rawBody) as {
      detail?: { message?: string; code?: string; status?: string } | string;
    };
    if (typeof parsed?.detail === 'string') {
      detailMsg = parsed.detail;
    } else if (parsed?.detail) {
      detailMsg = parsed.detail.message || '';
      detailCode = parsed.detail.code || parsed.detail.status || '';
    }
  } catch {
    detailMsg = rawBody.slice(0, 220);
  }

  if (httpStatus === 402 || detailCode === 'paid_plan_required') {
    return {
      status: 'paid_plan_required',
      message: `ElevenLabs blocked Voice ID ${voiceId} (HTTP ${httpStatus} paid_plan_required): ${
        detailMsg || 'Free ElevenLabs API keys cannot use shared Voice Library voices via the API.'
      } Upgrade your ElevenLabs plan or clone this voice into "My Voices" to hear this exact Voice ID.`,
    };
  }
  if (httpStatus === 404 || detailCode === 'voice_not_found') {
    return {
      status: 'voice_not_found',
      message: `ElevenLabs Voice ID ${voiceId} was not found on your account (HTTP ${httpStatus} voice_not_found). Make sure the exact case-sensitive ID exists and is added to "My Voices".`,
    };
  }
  if (httpStatus === 429 || detailCode === 'quota_exceeded') {
    return {
      status: 'quota_or_rate_limit',
      message: `ElevenLabs quota or rate limit exceeded for ${voiceId} (HTTP ${httpStatus} ${detailCode || 'rate_limit'}): ${
        detailMsg || 'Quota exceeded or rate limit hit.'
      }`,
    };
  }
  if (httpStatus === 401) {
    return {
      status: 'invalid_key',
      message: `ElevenLabs API key was rejected or lacks TTS permission (HTTP 401 ${detailCode || 'unauthorized'}): ${
        detailMsg || 'Unauthorized'
      }.`,
    };
  }
  return {
    status: 'error',
    message: `ElevenLabs returned HTTP ${httpStatus}${detailCode ? ` (${detailCode})` : ''} for ${voiceId}: ${
      detailMsg || 'Unknown API error'
    }.`,
  };
}

export async function verifyElevenLabsVoiceId(
  voiceIdOverride?: string,
  apiKeyOverride?: string
): Promise<VoiceDiagnosticState> {
  const voiceId = (voiceIdOverride || resolveActiveElevenLabsVoiceId()).trim();
  const apiKey = (apiKeyOverride || resolveElevenLabsApiKey()).trim();

  if (!apiKey) {
    return recordVoiceDiagnostic({
      status: 'missing_key',
      requestedVoiceId: voiceId,
      actualVoiceId: voiceId,
      actualProvider: null,
      fallbackTriggered: false,
      httpStatus: null,
      message: 'ELEVENLABS_API_KEY is not configured yet.',
    });
  }

  const profile = await fetchElevenLabsNativeVoiceSettings(voiceId, apiKey);
  const voiceSettings = buildSpeakerLockedVoiceSettings(profile, voiceId);

  try {
    const res = await fetch(
      `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=mp3_44100_128`,
      {
        method: 'POST',
        headers: {
          'xi-api-key': apiKey,
          'Content-Type': 'application/json',
          Accept: 'audio/mpeg',
        },
        body: JSON.stringify({
          text: 'Salam.',
          model_id: 'eleven_multilingual_v2',
          voice_settings: voiceSettings,
        }),
        signal: AbortSignal.timeout(15_000),
      }
    );

    if (res.ok) {
      await res.arrayBuffer().catch(() => undefined);
      return recordVoiceDiagnostic({
        status: 'ok',
        requestedVoiceId: voiceId,
        actualVoiceId: voiceId,
        actualProvider: 'elevenlabs',
        fallbackTriggered: false,
        httpStatus: 200,
        voiceName: profile?.voiceName,
        message: `Voice ID ${voiceId}${profile?.voiceName ? ` (${profile.voiceName})` : ''} is verified and speaking directly via ElevenLabs.`,
      });
    }

    const errText = await res.text().catch(() => '');
    const classified = classifyElevenLabsHttpError(res.status, errText, voiceId);
    return recordVoiceDiagnostic({
      status: classified.status,
      requestedVoiceId: voiceId,
      actualVoiceId: voiceId,
      actualProvider: null,
      fallbackTriggered: true,
      httpStatus: res.status,
      voiceName: profile?.voiceName,
      message: classified.message,
    });
  } catch (err) {
    return recordVoiceDiagnostic({
      status: 'error',
      requestedVoiceId: voiceId,
      actualVoiceId: voiceId,
      actualProvider: null,
      fallbackTriggered: false,
      httpStatus: null,
      message: `Could not reach ElevenLabs API: ${(err as Error).message}`,
    });
  }
}

function resolveFfmpegBin(): string {
  if (typeof ffmpegStatic === 'string' && ffmpegStatic && fs.existsSync(ffmpegStatic)) {
    return ffmpegStatic;
  }
  return 'ffmpeg';
}

export function resolveElevenLabsApiKey(): string {
  const dbKey = (vipStore.getRuntimeApiKeys().elevenLabsApiKey || '').trim();
  if (dbKey && dbKey.length >= 10 && !dbKey.startsWith('MY_')) {
    return dbKey;
  }
  const envKey = (process.env.ELEVENLABS_API_KEY || '').trim();
  if (envKey && envKey.length >= 10 && !envKey.startsWith('MY_')) {
    return envKey;
  }
  return '';
}

export function isElevenLabsConfigured(): boolean {
  return Boolean(resolveElevenLabsApiKey());
}

export function maskApiKeyPreview(rawKey?: string): string {
  const clean = String(rawKey || '').trim();
  if (!clean) return 'Not Set';
  if (clean.length <= 10) return '••••';
  return `${clean.slice(0, 6)}••••${clean.slice(-4)}`;
}

export function getVoiceConversionProviderSummary(): string {
  const hasEleven = isElevenLabsConfigured();
  const hasGroq = isGroqConfigured();
  if (hasEleven) return 'ElevenLabs Speech-to-Speech (eleven_multilingual_sts_v2)';
  if (hasGroq) return 'Groq Whisper + Standard TTS Fallback (Set ELEVENLABS_API_KEY for ElevenLabs Voice)';
  return 'Not Configured (Use .voicechg setkey <key> or set ELEVENLABS_API_KEY)';
}

export function resolveFemalePreset(rawName?: string): {
  preset: FemaleVoicePreset;
  customElevenLabsId?: string;
} {
  const clean = String(rawName || '').trim();
  const lower = clean.toLowerCase();

  // Direct match to built-in preset IDs or aliases
  const matched =
    FEMALE_VOICE_PRESETS.find((p) => p.id === lower) ||
    (lower === 'gigi' ||
    lower === 'zoya' ||
    lower === 'video' ||
    lower === 'cute' ||
    lower === 'playful' ||
    lower === 'anime' ||
    lower === 'bubbly' ||
    lower === 'sweet' ||
    lower === 'jessica'
      ? FEMALE_VOICE_PRESETS.find((p) => p.id === 'zoya')
      : undefined) ||
    (lower === 'mimi' || lower === 'laura'
      ? FEMALE_VOICE_PRESETS.find((p) => p.id === 'mimi')
      : undefined) ||
    (lower === 'pakistani' || lower === 'hira' || lower === 'pk' || lower === 'lily'
      ? FEMALE_VOICE_PRESETS.find((p) => p.id === 'urdu')
      : undefined) ||
    (lower === 'sarah' || lower === 'natural' || lower === 'default' || lower === 'female'
      ? FEMALE_VOICE_PRESETS.find((p) => p.id === 'aria')
      : undefined) ||
    (lower === 'alice'
      ? FEMALE_VOICE_PRESETS.find((p) => p.id === 'rachel')
      : undefined) ||
    (lower === 'matilda'
      ? FEMALE_VOICE_PRESETS.find((p) => p.id === 'soft')
      : undefined);

  if (matched) {
    return { preset: matched };
  }

  // Allow custom ElevenLabs Voice ID (alphanumeric 10-60 chars, case-sensitive)
  if (isValidElevenLabsVoiceId(clean) && lower !== 'default') {
    return {
      preset: FEMALE_VOICE_PRESETS[0],
      customElevenLabsId: clean,
    };
  }

  return { preset: FEMALE_VOICE_PRESETS[0] };
}

export function markBotGeneratedVoiceMsgId(msgId?: string | null): void {
  const id = String(msgId || '').trim();
  if (!id) return;
  const now = Date.now();
  generatedVoiceMsgIds.set(id, now);
  if (generatedVoiceMsgIds.size > 400) {
    for (const [k, ts] of generatedVoiceMsgIds.entries()) {
      if (now - ts > GENERATED_MSG_TTL_MS) {
        generatedVoiceMsgIds.delete(k);
      }
    }
    while (generatedVoiceMsgIds.size > 400) {
      const oldest = generatedVoiceMsgIds.keys().next().value;
      if (!oldest) break;
      generatedVoiceMsgIds.delete(oldest);
    }
  }
}

export function isBotGeneratedVoiceMsgId(msgId?: string | null): boolean {
  const id = String(msgId || '').trim();
  if (!id) return false;
  const ts = generatedVoiceMsgIds.get(id);
  if (!ts) return false;
  if (Date.now() - ts > GENERATED_MSG_TTL_MS) {
    generatedVoiceMsgIds.delete(id);
    return false;
  }
  return true;
}

export function tryLockVoiceChgMsg(msgId?: string | null): boolean {
  const id = String(msgId || '').trim();
  if (!id) return true;
  if (activeVoiceMsgLocks.has(id)) return false;
  activeVoiceMsgLocks.add(id);
  return true;
}

export function releaseVoiceChgMsg(msgId?: string | null): void {
  const id = String(msgId || '').trim();
  if (!id) return;
  activeVoiceMsgLocks.delete(id);
}

export function markVoiceChgSourceReplyHandled(sourceMsgId?: string | null): void {
  const id = String(sourceMsgId || '').trim();
  if (!id) return;
  convertedSourceMsgIds.set(id, Date.now());
  if (convertedSourceMsgIds.size > 400) {
    const oldest = convertedSourceMsgIds.keys().next().value;
    if (oldest) convertedSourceMsgIds.delete(oldest);
  }
}

export function isReplyToConvertedVoiceSource(quotedStanzaId?: string | null): boolean {
  const id = String(quotedStanzaId || '').trim();
  if (!id) return false;
  const ts = convertedSourceMsgIds.get(id);
  if (!ts) return false;
  if (Date.now() - ts > GENERATED_MSG_TTL_MS) {
    convertedSourceMsgIds.delete(id);
    return false;
  }
  return true;
}

export function armOneShotVoiceChg(chatCandidates: string[], preset?: string): void {
  const expiresAt = Date.now() + ONE_SHOT_TTL_MS;
  for (const raw of chatCandidates) {
    const key = String(raw || '').trim();
    if (!key) continue;
    oneShotVoiceTriggers.set(key, { preset, expiresAt });
  }
}

export function consumeOneShotVoiceChg(chatCandidates: string[]): { matched: boolean; preset?: string } {
  const now = Date.now();
  for (const raw of chatCandidates) {
    const key = String(raw || '').trim();
    if (!key) continue;
    const hit = oneShotVoiceTriggers.get(key);
    if (!hit) continue;
    for (const k of chatCandidates) {
      if (k) oneShotVoiceTriggers.delete(k);
    }
    if (hit.expiresAt > now) {
      return { matched: true, preset: hit.preset };
    }
  }
  return { matched: false };
}

async function normalizeInputAudioToMp3(
  inputBuffer: Buffer,
  mimeHint?: string
): Promise<{ buffer: Buffer; mimeType: string; ext: 'mp3' | 'ogg' | 'wav' | 'm4a' }> {
  const mt = String(mimeHint || '').toLowerCase();
  const inExt = mt.includes('ogg') || mt.includes('opus')
    ? 'ogg'
    : mt.includes('wav')
      ? 'wav'
      : mt.includes('mp4') || mt.includes('m4a') || mt.includes('aac')
        ? 'm4a'
        : mt.includes('webm')
          ? 'webm'
          : 'mp3';

  if (!(await isFfmpegAvailable())) {
    const safeExt = inExt === 'webm' ? 'ogg' : inExt;
    return {
      buffer: inputBuffer,
      mimeType: safeExt === 'ogg' ? 'audio/ogg' : safeExt === 'wav' ? 'audio/wav' : safeExt === 'm4a' ? 'audio/mp4' : 'audio/mp3',
      ext: safeExt,
    };
  }

  const bin = resolveFfmpegBin();
  const tmpDir = os.tmpdir();
  const id = `fkmd_vc_in_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const inPath = path.join(tmpDir, `${id}.${inExt}`);
  const outPath = path.join(tmpDir, `${id}.mp3`);

  try {
    await fs.promises.writeFile(inPath, inputBuffer);
    await execFileAsync(
      bin,
      [
        '-y',
        '-i', inPath,
        '-vn',
        '-c:a', 'libmp3lame',
        '-b:a', '128k',
        '-ar', '44100',
        '-ac', '1',
        outPath,
      ],
      { timeout: 25_000 }
    );
    const outBuf = await fs.promises.readFile(outPath);
    if (outBuf.length > 0) {
      return { buffer: outBuf, mimeType: 'audio/mp3', ext: 'mp3' };
    }
  } finally {
    await fs.promises.unlink(inPath).catch(() => {});
    await fs.promises.unlink(outPath).catch(() => {});
  }

  return { buffer: inputBuffer, mimeType: 'audio/mp3', ext: 'mp3' };
}

async function requestElevenLabsSts(
  mp3Buffer: Buffer,
  voiceId: string,
  apiKey: string
): Promise<Response> {
  const nativeProfile = await fetchElevenLabsNativeVoiceSettings(voiceId, apiKey);
  const voiceSettings = buildSpeakerLockedVoiceSettings(nativeProfile, voiceId);

  const form = new FormData();
  form.append('audio', new Blob([new Uint8Array(mp3Buffer)], { type: 'audio/mpeg' }), 'voice_note.mp3');
  form.append('model_id', 'eleven_multilingual_sts_v2');
  form.append('voice_settings', JSON.stringify(voiceSettings));
  form.append('remove_background_noise', 'true');

  const endpoint = `https://api.elevenlabs.io/v1/speech-to-speech/${encodeURIComponent(voiceId)}?output_format=mp3_44100_128`;
  return fetch(endpoint, {
    method: 'POST',
    headers: {
      'xi-api-key': apiKey,
      Accept: 'audio/mpeg',
    },
    body: form,
    signal: AbortSignal.timeout(45_000),
  });
}

async function convertViaElevenLabsSts(
  mp3Buffer: Buffer,
  voiceId: string
): Promise<{
  audioBuffer: Buffer;
  ext: 'mp3';
  usedVoiceId: string;
  fallbackReason?: string;
}> {
  const apiKey = resolveElevenLabsApiKey();
  if (!apiKey) {
    throw new Error('ELEVENLABS_API_KEY is not configured.');
  }

  let usedVoiceId = voiceId;
  let fallbackReason: string | undefined;
  const res = await requestElevenLabsSts(mp3Buffer, voiceId, apiKey);

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    const classified = classifyElevenLabsHttpError(res.status, errText, voiceId);
    const premadeFallbackId = resolvePremadeFallbackVoiceId(voiceId);
    if ((res.status === 402 || res.status === 404) && voiceId !== premadeFallbackId) {
      logger.warn('voicechg', classified.message);
      fallbackReason = classified.message;
      usedVoiceId = premadeFallbackId;
      const fallbackRes = await requestElevenLabsSts(mp3Buffer, premadeFallbackId, apiKey);
      if (!fallbackRes.ok) {
        const fbErr = await fallbackRes.text().catch(() => '');
        const fbClassified = classifyElevenLabsHttpError(fallbackRes.status, fbErr, usedVoiceId);
        logger.error('voicechg', `ElevenLabs STS premade fallback failed: ${fbClassified.message}`);
        recordVoiceDiagnostic({
          status: fbClassified.status,
          requestedVoiceId: voiceId,
          actualVoiceId: usedVoiceId,
          actualProvider: null,
          fallbackTriggered: true,
          httpStatus: fallbackRes.status,
          message: `${classified.message} | Fallback ${fbClassified.message}`,
        });
        throw new Error(fbClassified.message);
      }
      const arr = await fallbackRes.arrayBuffer();
      const out = Buffer.from(arr);
      if (out.length === 0) {
        throw new Error('ElevenLabs STS returned an empty audio stream.');
      }
      recordVoiceDiagnostic({
        status: classified.status,
        requestedVoiceId: voiceId,
        actualVoiceId: usedVoiceId,
        actualProvider: 'elevenlabs',
        fallbackTriggered: true,
        httpStatus: res.status,
        message: classified.message,
      });
      return { audioBuffer: out, ext: 'mp3', usedVoiceId, fallbackReason };
    }

    logger.error('voicechg', classified.message);
    recordVoiceDiagnostic({
      status: classified.status,
      requestedVoiceId: voiceId,
      actualVoiceId: voiceId,
      actualProvider: null,
      fallbackTriggered: false,
      httpStatus: res.status,
      message: classified.message,
    });
    throw new Error(classified.message);
  }

  const arr = await res.arrayBuffer();
  const out = Buffer.from(arr);
  if (out.length === 0) {
    throw new Error('ElevenLabs STS returned an empty audio stream.');
  }
  recordVoiceDiagnostic({
    status: 'ok',
    requestedVoiceId: voiceId,
    actualVoiceId: usedVoiceId,
    actualProvider: 'elevenlabs',
    fallbackTriggered: false,
    httpStatus: 200,
    message: `Voice ID ${usedVoiceId} converted audio via ElevenLabs STS.`,
  });
  return { audioBuffer: out, ext: 'mp3', usedVoiceId };
}

export async function synthesizeSpeechFallbackMp3Parts(text: string): Promise<Buffer[]> {
  const clean = text.trim().slice(0, 650);
  if (!clean) {
    throw new Error('Could not synthesize voice note: text is empty.');
  }
  const lang = /[\u0600-\u06FF]/.test(clean) ? 'ur' : 'en';
  const chunks = splitTtsChunks(clean, 180);
  const parts: Buffer[] = [];

  for (const chunk of chunks) {
    const url = `https://translate.google.com/translate_tts?ie=UTF-8&q=${encodeURIComponent(
      chunk
    )}&tl=${encodeURIComponent(lang)}&client=tw-ob`;
    const res = await fetch(url, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      throw new Error(`Fallback TTS returned HTTP ${res.status}`);
    }
    const arr = await res.arrayBuffer();
    const buf = Buffer.from(arr);
    if (buf.length > 0) {
      parts.push(buf);
    }
  }

  if (parts.length === 0) {
    throw new Error('Fallback TTS returned empty audio.');
  }
  return parts;
}

export interface WhatsAppVoiceNotePayload {
  buffer: Buffer;
  mimetype?: string;
  ptt?: boolean;
  seconds?: number;
  waveform?: Uint8Array;
}

export async function sendWhatsAppVoiceNote(
  sock: WASocket,
  chatId: string,
  voice: WhatsAppVoiceNotePayload | null | undefined,
  options?: {
    quoted?: WAMessage;
    logModule?: string;
    useDirectSend?: boolean;
  }
): Promise<WAMessage | undefined> {
  const mod = options?.logModule || 'voice';
  if (!voice || !Buffer.isBuffer(voice.buffer) || voice.buffer.length === 0) {
    logger.error(mod, `Skipped sending voice note in ${chatId}: audio buffer is empty or invalid.`);
    return undefined;
  }

  const mimetype = String(voice.mimetype || '').trim() || 'audio/ogg; codecs=opus';
  const seconds = Math.max(1, Math.round(Number(voice.seconds || 1)));
  const content = {
    audio: voice.buffer,
    mimetype,
    ptt: true as const,
    seconds,
    ...(voice.waveform && voice.waveform.length > 0 ? { waveform: voice.waveform } : {}),
  };

  const sent = options?.useDirectSend
    ? await sock.sendMessage(
        chatId,
        content,
        options?.quoted ? { quoted: options.quoted } : undefined
      )
    : await pacedSendMessage(
        sock,
        chatId,
        content,
        options?.quoted ? { quoted: options.quoted } : undefined
      );

  if (sent?.key?.id) {
    markBotGeneratedVoiceMsgId(sent.key.id);
  }
  return sent;
}

export interface ConvertedFemaleVoiceResult {
  buffer: Buffer;
  mimetype: 'audio/ogg; codecs=opus';
  ptt: true;
  seconds: number;
  waveform: Uint8Array;
  provider: 'elevenlabs' | 'google_tts';
  presetId: string;
  presetLabel: string;
  voiceIdUsed?: string;
  fallbackReason?: string;
  transcript?: string;
}

export async function convertVoiceNoteToFemaleVoice(params: {
  audioBuffer: Buffer;
  inputMimeType?: string;
  presetName?: string;
  explicitPresetRequested?: boolean;
}): Promise<ConvertedFemaleVoiceResult> {
  if (!params.audioBuffer || params.audioBuffer.length === 0) {
    throw new Error('Voice note audio buffer is empty.');
  }
  if (params.audioBuffer.length > MAX_VOICE_INPUT_BYTES) {
    throw new Error('Voice note exceeds the 15 MB conversion limit.');
  }

  await vipStore.refreshRuntimeApiKeysLive();

  const hasEleven = isElevenLabsConfigured();
  const hasGroq = isGroqConfigured();
  if (!hasEleven && !hasGroq) {
    throw new Error(
      'Voice conversion API is not configured. Set ELEVENLABS_API_KEY in Admin Panel or environment variables.'
    );
  }

  const { preset, customElevenLabsId } = resolveFemalePreset(params.presetName);
  const activeVoiceOverride = resolveActiveElevenLabsVoiceId();
  const isDefaultSelection =
    !params.explicitPresetRequested ||
    !params.presetName ||
    params.presetName.trim().toLowerCase() === 'default';
  const targetElevenLabsVoiceId =
    customElevenLabsId || (isDefaultSelection ? activeVoiceOverride : preset.elevenLabsId);

  const normalized = await normalizeInputAudioToMp3(params.audioBuffer, params.inputMimeType);

  let rawOutputParts: Buffer[] = [];
  const rawOutputExt: 'mp3' | 'wav' = 'mp3';
  let provider: 'elevenlabs' | 'google_tts' = 'elevenlabs';
  let usedVoiceId: string = targetElevenLabsVoiceId;
  let fallbackReason: string | undefined;
  let transcript: string | undefined;
  let primaryError: Error | null = null;

  if (hasEleven) {
    try {
      const sts = await convertViaElevenLabsSts(normalized.buffer, targetElevenLabsVoiceId);
      rawOutputParts = [sts.audioBuffer];
      provider = 'elevenlabs';
      usedVoiceId = sts.usedVoiceId;
      fallbackReason = sts.fallbackReason;
    } catch (err) {
      primaryError = err as Error;
      logger.warn('voicechg', `ElevenLabs STS failed: ${primaryError.message}`);
    }
  }

  if (rawOutputParts.length === 0 && hasGroq) {
    transcript = await transcribeAudioWithGroqWhisper(normalized.buffer, normalized.mimeType);
    if (transcript) {
      rawOutputParts = await synthesizeSpeechFallbackMp3Parts(transcript);
      provider = 'google_tts';
      usedVoiceId = 'google_tts';
      fallbackReason = primaryError?.message;
    }
  }

  if (rawOutputParts.length === 0) {
    throw primaryError || new Error('Voice conversion failed: no active voice synthesis provider succeeded.');
  }

  const hasFfmpeg = await isFfmpegAvailable();
  if (!hasFfmpeg) {
    throw new Error('FFmpeg is required to encode converted audio into WhatsApp OGG/Opus PTT voice note.');
  }

  const pttVoice = await convertAudioPartsToWhatsAppVoice(rawOutputParts, rawOutputExt);
  if (!pttVoice.buffer || pttVoice.buffer.length === 0) {
    throw new Error('FFmpeg produced an empty OGG/Opus voice note buffer.');
  }

  const label = fallbackReason
    ? `Fallback (${usedVoiceId})`
    : customElevenLabsId || isDefaultSelection
      ? `Voice ID (${usedVoiceId})`
      : preset.label;

  return {
    buffer: pttVoice.buffer,
    mimetype: 'audio/ogg; codecs=opus',
    ptt: true,
    seconds: pttVoice.seconds,
    waveform: pttVoice.waveform,
    provider,
    presetId: usedVoiceId,
    presetLabel: label,
    voiceIdUsed: usedVoiceId,
    ...(fallbackReason ? { fallbackReason } : {}),
    ...(transcript ? { transcript } : {}),
  };
}
