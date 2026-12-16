import {
  groqChatCompletion,
  isGroqConfigured,
  resolveGroqApiKey,
  transcribeAudioWithGroqWhisper,
} from './groqService.ts';
import {
  extractContextInfo,
  getBotJids,
  isLidUser,
  jidUserPart,
  normalizeBareJid,
} from './jidHelper.ts';
import { logger } from './logger.ts';
import { convertAudioPartsToWhatsAppVoice, isFfmpegAvailable } from './mediaHelper.ts';
import { DEPRECATED_LEGACY_VOICE_IDS, getInitialEnvRuntimeKeys, vipStore } from './vipStore.ts';
import {
  buildSpeakerLockedVoiceSettings,
  classifyElevenLabsHttpError,
  DEFAULT_ELEVENLABS_VOICE_ID,
  DEFAULT_PREMADE_ELEVENLABS_VOICE_ID,
  fetchElevenLabsNativeVoiceSettings,
  getLastVoiceDiagnostic,
  isValidElevenLabsVoiceId,
  maskApiKeyPreview,
  recordVoiceDiagnostic,
  resolveActiveElevenLabsVoiceId,
  resolveElevenLabsApiKey,
  resolvePremadeFallbackVoiceId,
  synthesizeSpeechFallbackMp3Parts,
  VIDEO_STYLE_VOICE_IDS,
  type VoiceDiagnosticState,
} from './voiceChanger.ts';
import type { WAMessage, WASocket } from '@whiskeysockets/baileys';

export const DEFAULT_JARVIS_FEMALE_VOICE_ID = DEFAULT_ELEVENLABS_VOICE_ID; // Active ElevenLabs Female Voice ID (hO2yZ8lxM3axUxL8OeKX)
export const PREMADE_FEMALE_FALLBACK_VOICE_ID = DEFAULT_PREMADE_ELEVENLABS_VOICE_ID; // Premade female fallback if account plan blocks library voices

export const FADI_KING_PROMO_TEXT = [
  'یہ سروس فادی کنگ کی طرف سے پیش کی گئی تھی۔ اگر آپ کو مزید ایسی پرو ایپس یا ٹولز چاہیے تو فادی کنگ کا آفیشل سٹور وزٹ کریں: https://fadi-king-store11.vercel.app/',
  'اور آپ فادی کنگ کا آفیشل ایم ڈی بوٹ بھی استعمال کر سکتے ہیں جو بالکل محفوظ ہے: https://fadi-king-md-production.up.railway.app',
  'نوٹ: اگر آپ کو اپنی کسی بھی قسم کی ویب سائٹ بنوانی ہو تو ڈویلپر فادی کنگ سے براہِ راست واٹس ایپ پر رابطہ کریں: +92 306 5001442',
].join('\n');

export const FADI_KING_PROMO_VOICE =
  'یہ سروس فادی کنگ کی طرف سے پیش کی گئی تھی۔ اگر آپ کو مزید ایسی پرو ایپس یا ٹولز چاہئیں تو فادی کنگ کا آفیشل سٹور وزٹ کریں، اور آپ فادی کنگ کا آفیشل ایم ڈی بوٹ بھی استعمال کر سکتے ہیں جو بالکل محفوظ ہے۔ نوٹ: اگر آپ کو اپنی کسی بھی قسم کی ویب سائٹ بنوانی ہو تو ڈویلپر فادی کنگ سے براہِ راست واٹس ایپ پر رابطہ کریں: +92 306 5001442۔';

export function sanitizePersonaText(rawText: string): string {
  let out = String(rawText || '').trim();
  if (!out) return '';
  // Strictly strip any leaked AI persona/model names
  out = out
    .replace(/\bjarvis(?:\s+(?:female\s+)?ai)?\b/gi, 'فادی کنگ ڈیجیٹل اسسٹنٹ')
    .replace(/جاروس(?:\s*اے\s*آئی)?/g, 'فادی کنگ ڈیجیٹل اسسٹنٹ')
    .replace(/\b(?:gemini|groq|llama(?:\s*-?\s*\d+(?:\.\d+)?)?|chatgpt|gpt-?\d*|openai|claude|anthropic|google\s+ai)\b/gi, 'فادی کنگ ڈیجیٹل اسسٹنٹ');
  // Remove any accidental partial promo block so appendFadiKingPromo appends one clean canonical block
  out = out
    .replace(/یہ سروس فادی کنگ کی طرف سے پیش کی گئی تھی[\s\S]*$/m, '')
    .trim();
  return out;
}

export function isFadiKingServiceInquiry(userText: string): boolean {
  const clean = String(userText || '').trim();
  if (!clean) return false;
  return /(?:fadi\s*king.*(?:store|bot|web|site|app|tool|contact|number|service|link)|(?:website|web\s*site|web\s*dev|pro\s*apps?|tools?\s*(?:chahiye|chaiye|store|link|btao|batao|den|do)|md\s*bot|official\s*bot|store\s*link|developer\s*contact|fadi.*number)|ویب\s*سائٹ|پرو\s*ایپس|ایپس\s*یا\s*ٹولز|فادی\s*کنگ.*(?:نمبر|رابطہ|سٹور|بوٹ|ویب))/i.test(
    clean
  );
}

export function appendFadiKingPromo(rawText: string): string {
  const cleanCore = sanitizePersonaText(rawText);
  if (!cleanCore) {
    return FADI_KING_PROMO_TEXT;
  }
  return `${cleanCore}\n\n${FADI_KING_PROMO_TEXT}`;
}

export function appendFadiKingPromoIfRelevant(rawText: string, userQuery?: string): string {
  const cleanCore = sanitizePersonaText(rawText);
  if (!isFadiKingServiceInquiry(userQuery || '')) {
    return cleanCore;
  }
  if (!cleanCore) {
    return FADI_KING_PROMO_TEXT;
  }
  return `${cleanCore}\n\n${FADI_KING_PROMO_TEXT}`;
}

export function buildVoiceSpeechWithPromo(rawText: string, includePromo = false): string {
  const cleanCore = sanitizePersonaText(rawText)
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/[*_`~#>]/g, '')
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!includePromo) {
    return cleanCore.slice(0, 480);
  }
  const maxCoreLen = Math.max(160, 620 - FADI_KING_PROMO_VOICE.length - 4);
  const trimmedCore = cleanCore.slice(0, maxCoreLen).trim();
  return trimmedCore ? `${trimmedCore} ${FADI_KING_PROMO_VOICE}` : FADI_KING_PROMO_VOICE;
}

export function resolveJarvisVoiceId(): string {
  return resolveActiveElevenLabsVoiceId();
}

export function getJarvisStatusSummary(): {
  groqReady: boolean;
  groqPreview: string;
  groqSource: 'database' | 'env' | 'none';
  elevenLabsReady: boolean;
  voiceId: string;
  voiceIdSource: 'database' | 'env' | 'default';
  elevenLabsPreview: string;
  elevenLabsSource: 'database' | 'env' | 'none';
  voiceDiagnostic: VoiceDiagnosticState;
} {
  const dbKeys = vipStore.getRuntimeApiKeys();
  const initialEnv = getInitialEnvRuntimeKeys();
  const elKey = resolveElevenLabsApiKey();
  let groqKey = '';
  if (isGroqConfigured()) {
    try {
      groqKey = resolveGroqApiKey();
    } catch {
      groqKey = '';
    }
  }

  const rawEnvGroq = (initialEnv.groqApiKey || process.env.GROQ_API_KEY || '').trim();
  const hasEnvGroq = Boolean(rawEnvGroq && rawEnvGroq !== 'MY_GROQ_API_KEY' && !rawEnvGroq.startsWith('MY_'));
  const hasEnvEl = Boolean(
    (initialEnv.elevenLabsApiKey || process.env.ELEVENLABS_API_KEY || '').trim().length >= 10
  );
  const hasEnvVoice =
    (isValidElevenLabsVoiceId(initialEnv.elevenLabsVoiceId) &&
      !DEPRECATED_LEGACY_VOICE_IDS.has(String(initialEnv.elevenLabsVoiceId).trim())) ||
    (isValidElevenLabsVoiceId(initialEnv.elevenLabsFemaleVoiceId) &&
      !DEPRECATED_LEGACY_VOICE_IDS.has(String(initialEnv.elevenLabsFemaleVoiceId).trim()));

  return {
    groqReady: Boolean(groqKey),
    groqPreview: groqKey ? maskApiKeyPreview(groqKey) : 'Not Set',
    groqSource: dbKeys.groqApiKey ? 'database' : hasEnvGroq ? 'env' : 'none',
    elevenLabsReady: Boolean(elKey),
    voiceId: resolveJarvisVoiceId(),
    voiceIdSource: isValidElevenLabsVoiceId(dbKeys.elevenLabsVoiceId)
      ? 'database'
      : hasEnvVoice
        ? 'env'
        : 'default',
    elevenLabsPreview: elKey ? maskApiKeyPreview(elKey) : 'Not Set',
    elevenLabsSource: dbKeys.elevenLabsApiKey ? 'database' : hasEnvEl ? 'env' : 'none',
    voiceDiagnostic: getLastVoiceDiagnostic(),
  };
}

export async function isBotExplicitlyMentioned(
  sock: WASocket,
  msg: WAMessage,
  body: string
): Promise<{ mentioned: boolean; botJids: string[] }> {
  const botJids = await getBotJids(sock);
  if (botJids.length === 0) {
    return { mentioned: false, botJids: [] };
  }

  const botBareSet = new Set(botJids.map((j) => normalizeBareJid(j).toLowerCase()).filter(Boolean));
  const botUserSet = new Set(botJids.map((j) => jidUserPart(j).toLowerCase()).filter(Boolean));

  const ctxInfo = extractContextInfo(msg.message);
  const mentionedList = Array.isArray(ctxInfo?.mentionedJid) ? ctxInfo.mentionedJid : [];

  for (const rawMention of mentionedList) {
    const bare = normalizeBareJid(rawMention).toLowerCase();
    if (!bare) continue;
    if (botBareSet.has(bare)) {
      return { mentioned: true, botJids };
    }
    const userPart = jidUserPart(bare).toLowerCase();
    if (userPart && botUserSet.has(userPart)) {
      return { mentioned: true, botJids };
    }
    if (isLidUser(bare) && sock.signalRepository?.lidMapping?.getPNForLID) {
      try {
        const pn = await sock.signalRepository.lidMapping.getPNForLID(bare);
        const normPn = normalizeBareJid(pn).toLowerCase();
        const pnUser = jidUserPart(normPn).toLowerCase();
        if ((normPn && botBareSet.has(normPn)) || (pnUser && botUserSet.has(pnUser))) {
          return { mentioned: true, botJids };
        }
      } catch {
        // Ignore missing LID mapping
      }
    }
  }

  // Fallback for WhatsApp clients/forwards that preserve @<botNumber> in text without mentionedJid
  if (body) {
    for (const userPart of botUserSet) {
      if (!userPart || userPart.length < 6) continue;
      const escaped = userPart.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(`(?:^|\\s)@${escaped}(?=\\s|$|[,.:;!?])`, 'i');
      if (regex.test(body)) {
        return { mentioned: true, botJids };
      }
    }
  }

  return { mentioned: false, botJids };
}

export function stripBotMentionFromText(body: string, botJids: string[]): string {
  let cleaned = String(body || '').trim();
  if (!cleaned) return '';

  const userParts = Array.from(
    new Set(botJids.map((j) => jidUserPart(j)).filter((u) => Boolean(u && u.length >= 5)))
  );
  for (const user of userParts) {
    const escaped = user.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    cleaned = cleaned.replace(new RegExp(`@${escaped}\\b`, 'gi'), ' ');
  }
  return cleaned.replace(/\s+/g, ' ').trim();
}

export interface JarvisReplyOptions {
  senderName?: string;
  quotedText?: string;
  recentContext?: string;
  imageBuffer?: Buffer;
  imageMimeType?: string;
  audioBuffer?: Buffer;
  audioMimeType?: string;
  isGroup?: boolean;
}

export async function generateJarvisReply(
  userMessage: string,
  opts: JarvisReplyOptions = {}
): Promise<string> {
  await vipStore.refreshRuntimeApiKeysLive();

  const senderName = (opts.senderName || 'Friend').trim() || 'Friend';
  const prompt = userMessage.trim().slice(0, 2200);
  const hasAudio = Boolean(opts.audioBuffer && opts.audioBuffer.length > 0);
  const hasImage = Boolean(opts.imageBuffer && opts.imageBuffer.length > 0);

  let spokenTranscript = '';
  if (hasAudio && opts.audioBuffer) {
    spokenTranscript = (
      await transcribeAudioWithGroqWhisper(opts.audioBuffer, opts.audioMimeType)
    )
      .trim()
      .slice(0, 2200);
    if (!spokenTranscript && !prompt) {
      return 'معذرت، آپ کی وائس نوٹ صاف سمجھ نہیں آئی۔ براہِ کرم دوبارہ واضح آواز میں بھیج دیں۔';
    }
  }

  const contextSections: string[] = [];
  if (opts.recentContext?.trim()) {
    contextSections.push(`Recent chat context:\n${opts.recentContext.trim().slice(0, 1200)}`);
  }
  if (opts.quotedText?.trim()) {
    contextSections.push(`Quoted message:\n"${opts.quotedText.trim().slice(0, 700)}"`);
  }

  if (hasAudio) {
    if (spokenTranscript && prompt) {
      contextSections.push(
        `${senderName} sent a voice note with caption "${prompt}". Transcribed voice note: "${spokenTranscript}". Respond naturally in the same language (Pakistani Urdu/Roman Urdu or English) matching their conversational tone.`
      );
    } else if (spokenTranscript) {
      contextSections.push(
        `${senderName} sent a voice note saying: "${spokenTranscript}". Understand what they asked and reply naturally and briefly in the same language.`
      );
    } else {
      contextSections.push(`${senderName} said: ${prompt}`);
    }
  } else {
    contextSections.push(
      prompt
        ? `${senderName} said: ${prompt}`
        : hasImage
          ? `${senderName} shared an image without text. Politely ask in natural Pakistani Urdu what they want help with regarding this image.`
          : `${senderName} sent a message. Greet them warmly in natural Pakistani Urdu and ask how you can help.`
    );
  }

  const languageRule = hasAudio
    ? 'AUDIO-TO-AUDIO LANGUAGE RULE: Understand the incoming WhatsApp voice note transcript. Reply in the EXACT SAME language they spoke (natural Pakistani Urdu / Roman Urdu or English).'
    : 'LANGUAGE RULE: Always reply naturally in clear, casual Pakistani Urdu or Roman Urdu (matching the user’s style). Keep it short, friendly, and natural.';

  const activeVoiceId = resolveJarvisVoiceId();
  const activeVoiceEntry = vipStore.listSavedVoiceIds().find((v) => v.id === activeVoiceId);
  const isPlayfulCharacterActive =
    VIDEO_STYLE_VOICE_IDS.has(activeVoiceId) ||
    /\b(zoya|gigi|mimi|cute|playful|video\s*style)\b/i.test(activeVoiceEntry?.label || '');

  const systemInstruction = [
    'You are Fadi King’s friendly female WhatsApp assistant.',
    'STRICT IDENTITY RULE: Never mention or use the name "Jarvis", "Gemini", "Groq", "Llama", "ChatGPT", "Claude", or any AI model/persona name. If asked who you are or who made you, say you are Fadi King’s Digital Assistant.',
    'NATURAL FEMALE PERSONA: Speak politely and warmly like a natural Pakistani female assistant ("جی بالکل، میں بتا دیتی ہوں" / "جی میں کر دیتی ہوں").',
    languageRule,
    ...(isPlayfulCharacterActive
      ? [
          'CHARACTER TONE: Speak with a cute, playful, bubbly, expressive young Pakistani girl conversational vibe (like "اچھا اچھا... اب سمجھ آ گئی!") while keeping replies short and sweet.',
        ]
      : []),
    'ULTRA-SHORT & DIRECT: Keep every reply ultra-short, natural, and direct (1–2 brief sentences, under 30 words for casual questions). Zero fluff or robotic filler.',
    'NO REPETITIVE PROMO: Do NOT attach ads, store links, bot links, or developer phone numbers to normal everyday replies. Only share Fadi King’s store (https://fadi-king-store11.vercel.app/), bot (https://fadi-king-md-production.up.railway.app), or WhatsApp (+92 306 5001442) if the user specifically asks for tools, apps, a bot, website help, or Fadi King’s contact.',
    'VOICE-FRIENDLY STYLE: Avoid markdown (*, _, `), bullet lists, and heavy emojis so your text sounds smooth and natural when spoken aloud by ElevenLabs.',
  ].join(' ');

  const rawReply = await groqChatCompletion({
    systemInstruction,
    userPrompt: contextSections.join('\n\n'),
    maxTokens: 320,
    temperature: 0.7,
  });

  const text = sanitizePersonaText(rawReply);
  if (!text) {
    throw new Error('Assistant returned an empty reply.');
  }
  return text;
}

function cleanTextForFemaleSpeech(rawText: string, includePromo = false): string {
  return buildVoiceSpeechWithPromo(rawText, includePromo);
}

export interface JarvisVoiceResult {
  buffer: Buffer;
  mimetype: 'audio/ogg; codecs=opus';
  ptt: true;
  seconds: number;
  waveform: Uint8Array;
  provider: 'elevenlabs' | 'google_tts';
  voiceId: string;
  fallbackTriggered?: boolean;
  voiceErrorReason?: string;
}

async function callElevenLabsTtsApi(
  speechText: string,
  voiceId: string,
  apiKey: string
): Promise<Response> {
  const nativeProfile = await fetchElevenLabsNativeVoiceSettings(voiceId, apiKey);
  const voiceSettings = buildSpeakerLockedVoiceSettings(nativeProfile, voiceId);

  const endpoint = `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=mp3_44100_128`;
  return fetch(endpoint, {
    method: 'POST',
    headers: {
      'xi-api-key': apiKey,
      'Content-Type': 'application/json',
      Accept: 'audio/mpeg',
    },
    body: JSON.stringify({
      text: speechText,
      model_id: 'eleven_multilingual_v2',
      voice_settings: voiceSettings,
    }),
    signal: AbortSignal.timeout(30_000),
  });
}

export async function synthesizeJarvisFemaleVoice(
  replyText: string,
  opts: { includePromo?: boolean } = {}
): Promise<JarvisVoiceResult | null> {
  const speechText = cleanTextForFemaleSpeech(replyText, Boolean(opts.includePromo));
  if (!speechText) {
    logger.warn('assistant', 'Skipped voice synthesis: reply text had no speakable words.');
    return null;
  }

  await vipStore.refreshRuntimeApiKeysLive();

  const elevenKey = resolveElevenLabsApiKey();
  const preferredVoiceId = resolveJarvisVoiceId();

  let rawAudioParts: Buffer[] = [];
  const audioExt: 'mp3' | 'wav' = 'mp3';
  let usedProvider: 'elevenlabs' | 'google_tts' = 'elevenlabs';
  let usedVoiceId = preferredVoiceId;
  let fallbackTriggered = false;
  let elevenErrorMessage = '';
  let elevenStatus: ReturnType<typeof classifyElevenLabsHttpError>['status'] | null = null;
  let elevenHttpStatus: number | null = null;

  if (elevenKey) {
    try {
      let res = await callElevenLabsTtsApi(speechText, preferredVoiceId, elevenKey);

      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        const classified = classifyElevenLabsHttpError(res.status, errBody, preferredVoiceId);
        elevenErrorMessage = classified.message;
        elevenStatus = classified.status;
        elevenHttpStatus = res.status;
        logger.error('assistant', `ElevenLabs primary TTS failed (HTTP ${res.status}): ${classified.message}`);

        const premadeFallbackId = resolvePremadeFallbackVoiceId(preferredVoiceId);
        if ((res.status === 402 || res.status === 404) && preferredVoiceId !== premadeFallbackId) {
          fallbackTriggered = true;
          usedVoiceId = premadeFallbackId;
          logger.warn(
            'assistant',
            `Retrying ElevenLabs TTS with allowed premade female voice ${premadeFallbackId} after HTTP ${res.status} on ${preferredVoiceId}.`
          );
          res = await callElevenLabsTtsApi(speechText, premadeFallbackId, elevenKey);
          if (!res.ok) {
            const fbErrBody = await res.text().catch(() => '');
            const fbClassified = classifyElevenLabsHttpError(res.status, fbErrBody, premadeFallbackId);
            elevenHttpStatus = res.status;
            elevenStatus = fbClassified.status;
            elevenErrorMessage = `${classified.message} | Premade fallback (${premadeFallbackId}) HTTP ${res.status}: ${fbClassified.message}`;
            logger.error(
              'assistant',
              `ElevenLabs premade fallback TTS failed (HTTP ${res.status}): ${fbClassified.message}`
            );
          }
        }
      }

      if (res.ok) {
        const arr = await res.arrayBuffer();
        const buf = Buffer.from(arr);
        if (buf.length > 0) {
          rawAudioParts = [buf];
          usedProvider = 'elevenlabs';
          recordVoiceDiagnostic({
            status: fallbackTriggered && elevenStatus ? elevenStatus : 'ok',
            requestedVoiceId: preferredVoiceId,
            actualVoiceId: usedVoiceId,
            actualProvider: 'elevenlabs',
            fallbackTriggered,
            httpStatus: fallbackTriggered ? elevenHttpStatus : 200,
            message: fallbackTriggered
              ? elevenErrorMessage
              : `Voice ID ${usedVoiceId} synthesized audio cleanly via ElevenLabs.`,
          });
        } else {
          elevenErrorMessage = `ElevenLabs TTS returned HTTP ${res.status} with an empty audio stream for ${usedVoiceId}.`;
          elevenStatus = 'error';
          elevenHttpStatus = res.status;
          logger.error('assistant', elevenErrorMessage);
        }
      }
    } catch (elErr) {
      elevenErrorMessage = `ElevenLabs TTS request failed for ${usedVoiceId}: ${(elErr as Error).message}`;
      elevenStatus = 'error';
      logger.error('assistant', elevenErrorMessage);
    }
  } else {
    elevenStatus = 'missing_key';
    elevenErrorMessage = 'ELEVENLABS_API_KEY is not configured.';
    logger.warn('assistant', elevenErrorMessage);
  }

  // Fallback to Google TTS (same reliable fallback path as .voicechg) when ElevenLabs fails (e.g. 402/401/429/missing key)
  if (rawAudioParts.length === 0) {
    try {
      rawAudioParts = await synthesizeSpeechFallbackMp3Parts(speechText);
      usedProvider = 'google_tts';
      fallbackTriggered = true;
      usedVoiceId = 'google_tts';
      logger.warn(
        'assistant',
        `Using fallback TTS audio after ElevenLabs failure (${elevenHttpStatus ? `HTTP ${elevenHttpStatus}` : elevenStatus || 'unavailable'}): ${elevenErrorMessage}`
      );
      if (elevenStatus) {
        recordVoiceDiagnostic({
          status: elevenStatus,
          requestedVoiceId: preferredVoiceId,
          actualVoiceId: 'google_tts',
          actualProvider: 'google_tts',
          fallbackTriggered: true,
          httpStatus: elevenHttpStatus,
          message: elevenErrorMessage || 'Switched to fallback TTS provider.',
        });
      }
    } catch (fbTtsErr) {
      const fbMsg = `Fallback TTS also failed after ElevenLabs error (${elevenErrorMessage || 'none'}): ${(fbTtsErr as Error).message}`;
      logger.error('assistant', fbMsg);
      recordVoiceDiagnostic({
        status: elevenStatus || 'error',
        requestedVoiceId: preferredVoiceId,
        actualVoiceId: usedVoiceId,
        actualProvider: null,
        fallbackTriggered,
        httpStatus: elevenHttpStatus,
        message: fbMsg,
      });
      return null;
    }
  }

  const hasFfmpeg = await isFfmpegAvailable();
  if (!hasFfmpeg) {
    logger.error(
      'assistant',
      'FFmpeg is unavailable; refusing to send raw audio as WhatsApp PTT voice note.'
    );
    return null;
  }

  try {
    const voice = await convertAudioPartsToWhatsAppVoice(rawAudioParts, audioExt);
    if (!voice?.buffer || voice.buffer.length === 0) {
      logger.error('assistant', 'FFmpeg OGG/Opus conversion produced an empty voice note buffer.');
      return null;
    }
    return {
      buffer: voice.buffer,
      mimetype: 'audio/ogg; codecs=opus',
      ptt: true,
      seconds: voice.seconds,
      waveform: voice.waveform,
      provider: usedProvider,
      voiceId: usedVoiceId,
      fallbackTriggered,
      ...(elevenErrorMessage ? { voiceErrorReason: elevenErrorMessage } : {}),
    };
  } catch (ffmpegErr) {
    logger.error(
      'assistant',
      `FFmpeg OGG/Opus encode failed (${usedProvider} / ${usedVoiceId}): ${(ffmpegErr as Error).message}`
    );
    return null;
  }
}
