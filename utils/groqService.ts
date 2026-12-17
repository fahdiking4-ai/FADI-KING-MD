import { vipStore } from './vipStore.ts';

export const GROQ_CHAT_MODEL = 'openai/gpt-oss-120b';
export const GROQ_WHISPER_MODEL = 'whisper-large-v3-turbo';

function stripOuterQuotes(raw: string): string {
  const clean = String(raw || '').trim();
  if (
    (clean.startsWith('"') && clean.endsWith('"')) ||
    (clean.startsWith("'") && clean.endsWith("'"))
  ) {
    return clean.slice(1, -1).trim();
  }
  return clean;
}

function readRawGroqKey(): string {
  const dbKey = stripOuterQuotes(vipStore.getRuntimeApiKeys().groqApiKey || '');
  if (dbKey && dbKey !== 'MY_GROQ_API_KEY' && !dbKey.startsWith('MY_')) {
    return dbKey;
  }
  const envKey = stripOuterQuotes(process.env.GROQ_API_KEY || '');
  if (envKey && envKey !== 'MY_GROQ_API_KEY' && !envKey.startsWith('MY_')) {
    return envKey;
  }
  return '';
}

export function resolveGroqApiKey(): string {
  const key = readRawGroqKey();
  if (!key) {
    throw new Error('GROQ_API_KEY is not configured on the server.');
  }
  return key;
}

export function isGroqConfigured(): boolean {
  return Boolean(readRawGroqKey());
}

export interface GroqChatOptions {
  systemInstruction?: string;
  userPrompt: string;
  model?: string;
  temperature?: number;
  maxTokens?: number;
  jsonMode?: boolean;
  timeoutMs?: number;
}

interface GroqChatResponse {
  choices?: Array<{
    message?: {
      content?: string | null;
    };
  }>;
  error?: {
    message?: string;
  };
}

const GROQ_CHAT_MODEL_CHAIN = [
  GROQ_CHAT_MODEL,
  'qwen/qwen3.8-27b',
  'openai/gpt-oss-20b',
  'llama-3.3-70b-versatile',
];

const preferredModelByKeySuffix = new Map<string, { model: string; expiresAt: number }>();

export function clearGroqModelCache(): void {
  preferredModelByKeySuffix.clear();
}

function stripReasoningArtifacts(raw: string): string {
  return String(raw || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .trim();
}

export async function groqChatCompletion(opts: GroqChatOptions): Promise<string> {
  await vipStore.refreshRuntimeApiKeysLive();
  const apiKey = resolveGroqApiKey();
  const keyTag = apiKey.slice(-10);

  const messages: Array<{ role: 'system' | 'user'; content: string }> = [];
  if (opts.systemInstruction?.trim()) {
    messages.push({ role: 'system', content: opts.systemInstruction.trim() });
  }
  messages.push({ role: 'user', content: opts.userPrompt });

  const requestedModel = (opts.model || '').trim();
  const cachedPref = preferredModelByKeySuffix.get(keyTag);
  const startModel =
    requestedModel ||
    (cachedPref && cachedPref.expiresAt > Date.now() ? cachedPref.model : GROQ_CHAT_MODEL);

  const candidateModels = Array.from(
    new Set([startModel, ...GROQ_CHAT_MODEL_CHAIN].filter(Boolean))
  );

  let lastError: Error | null = null;
  for (const model of candidateModels) {
    const bodyPayload: Record<string, unknown> = {
      model,
      messages,
      temperature: typeof opts.temperature === 'number' ? opts.temperature : 0.65,
      max_tokens: Math.max(typeof opts.maxTokens === 'number' ? opts.maxTokens : 800, 750),
      ...(model.startsWith('openai/gpt-oss') ? { reasoning_effort: 'low' } : {}),
    };
    if (opts.jsonMode) {
      bodyPayload.response_format = { type: 'json_object' };
    }

    const doRequest = () =>
      fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(bodyPayload),
        signal: AbortSignal.timeout(opts.timeoutMs || 30_000),
      });

    let res = await doRequest();
    if (res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504) {
      await res.arrayBuffer().catch(() => undefined);
      await new Promise((r) => setTimeout(r, 1200));
      res = await doRequest();
    }

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      let errMsg = `Groq API returned HTTP ${res.status}`;
      try {
        const parsed = JSON.parse(errText) as GroqChatResponse;
        if (parsed?.error?.message) {
          errMsg = `Groq API error (HTTP ${res.status}): ${parsed.error.message}`;
        }
      } catch {
        if (errText.trim()) {
          errMsg = `Groq API error (HTTP ${res.status}): ${errText.slice(0, 220)}`;
        }
      }
      lastError = new Error(errMsg);
      if (
        res.status === 404 ||
        res.status === 400 && /model.*(?:not found|does not exist|decommissioned|not supported)/i.test(errMsg)
      ) {
        continue;
      }
      throw lastError;
    }

    const data = (await res.json()) as GroqChatResponse;
    const text = stripReasoningArtifacts(data?.choices?.[0]?.message?.content || '');
    if (!text) {
      lastError = new Error('Groq model returned an empty response.');
      continue;
    }

    preferredModelByKeySuffix.set(keyTag, {
      model,
      expiresAt: Date.now() + 10 * 60 * 1000,
    });
    return text;
  }

  throw lastError || new Error('Groq API did not return a valid completion.');
}

function normalizeAudioForWhisper(rawMime?: string): { mime: string; filename: string } {
  const base = String(rawMime || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  if (base === 'audio/mpeg' || base === 'audio/mp3') {
    return { mime: 'audio/mpeg', filename: 'voice_note.mp3' };
  }
  if (base === 'audio/wav' || base === 'audio/x-wav') {
    return { mime: 'audio/wav', filename: 'voice_note.wav' };
  }
  if (base === 'audio/mp4' || base === 'audio/m4a' || base === 'audio/x-m4a') {
    return { mime: 'audio/mp4', filename: 'voice_note.m4a' };
  }
  if (base === 'audio/webm') {
    return { mime: 'audio/webm', filename: 'voice_note.webm' };
  }
  if (base === 'audio/flac') {
    return { mime: 'audio/flac', filename: 'voice_note.flac' };
  }
  return { mime: 'audio/ogg', filename: 'voice_note.ogg' };
}

export async function transcribeAudioWithGroqWhisper(
  audioBuffer: Buffer,
  rawMimeType?: string
): Promise<string> {
  if (!audioBuffer || audioBuffer.length === 0) {
    throw new Error('Empty audio buffer provided for transcription.');
  }
  await vipStore.refreshRuntimeApiKeysLive();
  const apiKey = resolveGroqApiKey();
  const { mime, filename } = normalizeAudioForWhisper(rawMimeType);

  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(audioBuffer)], { type: mime }), filename);
  form.append('model', GROQ_WHISPER_MODEL);
  form.append('response_format', 'json');

  const res = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
    },
    body: form,
    signal: AbortSignal.timeout(35_000),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    let errMsg = `Groq Whisper returned HTTP ${res.status}`;
    try {
      const parsed = JSON.parse(errText) as { error?: { message?: string } };
      if (parsed?.error?.message) {
        errMsg = `Groq Whisper error (HTTP ${res.status}): ${parsed.error.message}`;
      }
    } catch {
      if (errText.trim()) {
        errMsg = `Groq Whisper error (HTTP ${res.status}): ${errText.slice(0, 220)}`;
      }
    }
    throw new Error(errMsg);
  }

  const data = (await res.json()) as { text?: string };
  return (data?.text || '').trim();
}

export interface AiChatReplyOptions {
  senderName?: string;
  quotedText?: string;
  recentContext?: string;
  imageBuffer?: Buffer;
  imageMimeType?: string;
  isGroup?: boolean;
  isAutoReply?: boolean;
}

export async function generateAiChatReply(
  userMessage: string,
  senderNameOrOptions: string | AiChatReplyOptions = 'Friend'
): Promise<string> {
  const opts: AiChatReplyOptions =
    typeof senderNameOrOptions === 'string'
      ? { senderName: senderNameOrOptions }
      : senderNameOrOptions || {};
  const senderName = (opts.senderName || 'Friend').trim() || 'Friend';
  const prompt = userMessage.trim().slice(0, 2500);
  if (!prompt && !opts.imageBuffer && !opts.quotedText) {
    throw new Error('Empty message for AI reply.');
  }

  const contextSections: string[] = [];
  if (opts.recentContext?.trim()) {
    contextSections.push(`Recent conversation context:\n${opts.recentContext.trim().slice(0, 1500)}`);
  }
  if (opts.quotedText?.trim()) {
    contextSections.push(`Replied/quoted message:\n"${opts.quotedText.trim().slice(0, 800)}"`);
  }
  if (opts.imageBuffer && opts.imageBuffer.length > 0 && !prompt) {
    contextSections.push(
      `${senderName} attached an image without text. Politely let them know in simple Pakistani Urdu that they can describe what they need help with about the image.`
    );
  } else {
    contextSections.push(
      prompt
        ? `${senderName}: ${prompt}`
        : `${senderName} shared a quoted message. Explain or answer it helpfully.`
    );
  }

  const conversationalGroupRule =
    opts.isGroup || opts.isAutoReply
      ? ' Keep replies ultra-short, warm, and natural in conversational Pakistani Roman Urdu or Urdu (1-2 brief sentences, no fake @mentions).'
      : ' Keep answers concise, warm, and helpful in natural Pakistani Roman Urdu or Urdu.';

  const systemInstruction =
    `You are Fadi King’s friendly female WhatsApp assistant. Always speak as a polite, natural Pakistani woman using feminine grammar (e.g. "bata deti hoon", "kar doon gi", "samajh gayi"). Use natural Pakistani Roman Urdu when the user writes in Roman Urdu (e.g. "haan bilkul", "koi tension nahi", "abhi dekh leti hoon") and strictly avoid Hindi-specific words like "dhanyavaad" or "kripya".${conversationalGroupRule} STRICT IDENTITY RULE: Never mention "Jarvis", "Gemini", "Groq", "Llama", "ChatGPT", "Claude", or any AI model name. Do NOT repeat promotions or links in normal chats; only share Fadi King's tools/store/website help if requested.`;

  return groqChatCompletion({
    systemInstruction,
    userPrompt: contextSections.join('\n\n'),
    maxTokens: 350,
    temperature: 0.7,
  });
}

async function runGroqTextTask(systemInstruction: string, prompt: string): Promise<string> {
  return groqChatCompletion({
    systemInstruction,
    userPrompt: prompt.slice(0, 12_000),
    maxTokens: 700,
    temperature: 0.65,
  });
}

export async function generateFactCheckReply(claim: string): Promise<string> {
  return runGroqTextTask(
    'You are an objective fact-checker for WhatsApp chats. Evaluate the claim clearly using WhatsApp markdown. Start with a bold Verdict (Likely True / Misleading / False / Needs Context / Unverified), then give 2-3 concise bullet points explaining why and noting any misinformation risks. Keep total output under 180 words.',
    `Fact-check this claim:\n${claim}`
  );
}

export async function generateGroupSummary(transcript: string, msgCount: number): Promise<string> {
  return runGroqTextTask(
    'You summarize WhatsApp group chat conversations clearly in concise bullet points. Highlight main topics discussed, key decisions/questions, and important updates. Match the dominant language (English/Urdu/Roman Urdu) and keep total output under 220 words.',
    `Summarize these recent ${msgCount} group messages:\n\n${transcript}`
  );
}

export async function generateGrammarCorrection(text: string): Promise<string> {
  return runGroqTextTask(
    'You are an expert English and Urdu/Roman Urdu editor. Check the text for grammar, spelling, punctuation, and clarity. Return:\n1) *Corrected Version:* (clean corrected text)\n2) *Notes:* (1-3 short bullet points on key fixes made, or "No errors found" if already clean). Keep concise for WhatsApp.',
    `Check and correct grammar/spelling/phrasing:\n${text}`
  );
}

const ROAST_ANGLES: string[] = [
  'always starting a gym/diet tomorrow (Monday forever)',
  'saying "on my way / pohanch gaya" while still on the bed',
  '3 AM overthinking & philosophy mode in group chat',
  '2% phone battery panic without carrying a charger',
  'adding 15 items to online shopping cart and closing the app',
  'blue-ticking messages for 6 hours then replying "sorry sota raha"',
  'gully cricket self-proclaimed captain who blames the pitch or sun',
  '10-minute voice notes that could have been a two-word text',
  'selfie with 7 filters asking "natural lag raha hoon na?"',
  'ordering extra biryani / chai and claiming "aaj mood nahi khane ka"',
  'blaming ping/lag every time they lose in PUBG/FreeFire/Ludo',
  'opening the fridge 5 times expecting new food to appear',
  'studying only the night before exams with 4 cups of chai',
  'typing for 3 minutes straight only to send "hmm" or "acha"',
  'alarm set at 6:00, 6:05, 6:10, 6:15 and waking up at 11:30 AM',
  'giving everyone relationship & life advice while single/clueless',
  'forgetting why they walked into a room',
  'screenshot hoarder whose gallery has 12,000 memes and zero space',
  'acting busy like a CEO while scrolling reels for 5 hours',
  'taking 40 minutes to pick a WhatsApp DP or bio',
  'forgetting wallet/cash right when the chai bill arrives',
  'using GPS on a familiar road and still taking the wrong turn',
  'hairstyle fixing in every car side-mirror or shop window',
  'appearing in group chat only when drama or giveaway starts',
];

let roastAngleBag: number[] = [];
const recentRoastLines: string[] = [];

function pickNextRoastAngle(): string {
  if (roastAngleBag.length === 0) {
    roastAngleBag = ROAST_ANGLES.map((_, idx) => idx);
    for (let i = roastAngleBag.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      [roastAngleBag[i], roastAngleBag[j]] = [roastAngleBag[j], roastAngleBag[i]];
    }
  }
  const idx = roastAngleBag.pop() ?? 0;
  return ROAST_ANGLES[idx];
}

export async function generatePlayfulRoast(targetName: string): Promise<string> {
  const angle = pickNextRoastAngle();
  const avoidSnippet =
    recentRoastLines.length > 0
      ? `\nStrictly DO NOT repeat, reuse, or paraphrase any of these recent jokes:\n- ${recentRoastLines.slice(-12).join('\n- ')}`
      : '';

  const prompt = [
    `Target friend: "${targetName}"`,
    `Assigned comedy angle (MUST base the roast on this specific angle): ${angle}`,
    `Write a fresh, punchy, hilarious 2-sentence playful roast in Roman Urdu / Desi WhatsApp group banter style (with 1-2 fitting emojis).`,
    `Avoid cliché "slow Wi-Fi" or "slow reply" jokes unless the assigned angle explicitly mentions them.`,
    avoidSnippet,
  ].join('\n');

  const text = await groqChatCompletion({
    systemInstruction:
      'You are a quick-witted WhatsApp group comedian fluent in Roman Urdu and English. Deliver sharp, relatable, clean, non-abusive playful roasts tailored to the assigned angle. Never use slurs, hate speech, profanity, or repeat generic clichés. Output ONLY the roast text without quotes or intro.',
    userPrompt: prompt,
    temperature: 0.9,
    maxTokens: 200,
  });

  recentRoastLines.push(text.slice(0, 140));
  if (recentRoastLines.length > 50) {
    recentRoastLines.shift();
  }
  return text;
}

export async function generatePoetryReply(topicOrMood: string): Promise<string> {
  return runGroqTextTask(
    'You are an eloquent poet fluent in Urdu shayari (both Urdu script and Roman Urdu) and English poetry. If the user writes in English or requests English poetry, write evocative English verse; otherwise write heartfelt, rhythmic Roman Urdu or Urdu shayari (4-6 lines) with a poetic title line. Format cleanly for WhatsApp without meta commentary.',
    `Write poetry/shayari matching this theme, mood, or request:\n${topicOrMood}`
  );
}

export async function generateBioOptionsReply(keywordsOrRole: string): Promise<string> {
  return runGroqTextTask(
    'You craft stylish, concise, memorable profile bios for WhatsApp, Instagram, and TikTok. Return 4 distinct numbered bio options (1-2 short lines each) with tasteful emojis matching the user’s keywords/vibe (e.g., Clean/Minimal, Attitude, Creative, Aesthetic). Keep each bio under 140 characters and skip extra chatter.',
    `Generate 4 stylish social profile bios for these keywords/profile details:\n${keywordsOrRole}`
  );
}
