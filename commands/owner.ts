import { isValidPhone, loadConfig, normalizePhone, saveConfig, saveConfigAndPersist } from '../config/bot.config.ts';
import { applyAlwaysOnlinePresenceAcrossSockets } from '../handlers/connection.ts';
import { dispatchOpenGcProtectedPost } from '../handlers/group.ts';
import { anticallStore } from '../utils/anticallStore.ts';
import { crashGuardStore } from '../utils/crashGuard.ts';
import { generateAiChatReply, isGroqConfigured } from '../utils/groqService.ts';
import {
  appendFadiKingPromoIfRelevant,
  getJarvisStatusSummary,
  sanitizePersonaText,
} from '../utils/jarvisService.ts';
import {
  detectAndParseImageIntent,
  generateCustomVisualPng,
} from '../utils/aiImageGenerator.ts';
import {
  extractBodyText,
  extractContextInfo,
  extractRawTargetCandidates,
  findParticipant,
  getBotJids,
  getCachedGroupMetadata,
  isLidUser,
  isParticipantAdmin,
  jidUserPart,
  normalizeBareJid,
} from '../utils/jidHelper.ts';
import { logger } from '../utils/logger.ts';
import {
  downloadMessageMedia,
  extractQuotedMessage,
  isViewOnceMediaMessage,
  unwrapViewOnce,
} from '../utils/mediaHelper.ts';
import { getRandomDelayMs } from '../utils/rateLimiter.ts';
import { executeMultiReport, reportStore } from '../utils/reportStore.ts';
import { vipStore } from '../utils/vipStore.ts';
import {
  FEMALE_VOICE_PRESETS,
  isValidElevenLabsVoiceId,
  maskApiKeyPreview,
  resolveFemalePreset,
  verifyElevenLabsVoiceId,
} from '../utils/voiceChanger.ts';
import type { BotCommand, CommandContext } from './types.ts';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function resolveDmOrMentionTarget(ctx: CommandContext): Promise<{
  primaryJid: string;
  candidates: string[];
  displayPhone: string;
} | null> {
  const candidates = new Set<string>();
  const add = (raw?: string | null) => {
    const bare = normalizeBareJid(raw);
    if (bare) candidates.add(bare);
  };

  const explicit = extractRawTargetCandidates(ctx.msg, ctx.args);
  if (explicit.length > 0) {
    for (const c of explicit) add(c);
  } else if (!ctx.isGroup && ctx.chatId) {
    // Inside someone's DM/IB: target the DM peer directly (works whether owner sent it fromMe or not)
    add(ctx.msg?.key?.remoteJidAlt);
    add(ctx.chatId);
  }

  for (const c of Array.from(candidates)) {
    if (isLidUser(c) && ctx.sock?.signalRepository?.lidMapping?.getPNForLID) {
      try {
        const pn = await ctx.sock.signalRepository.lidMapping.getPNForLID(c);
        if (pn) add(pn);
      } catch {
        // Ignore missing LID mapping
      }
    }
  }

  const all = Array.from(candidates);
  if (all.length === 0) return null;

  const pnJid = all.find((j) => j.endsWith('@s.whatsapp.net'));
  const primaryJid = pnJid || all[0];
  const displayPhone = normalizePhone(jidUserPart(primaryJid));

  return { primaryJid, candidates: all, displayPhone };
}

async function resolveBanOrUnbanInput(ctx: CommandContext): Promise<{
  primaryJid: string;
  candidates: string[];
  displayPhone: string;
  reason: string;
  quotedMsgId?: string;
} | null> {
  const ctxInfo = extractContextInfo(ctx.msg?.message);
  const quotedMsgId = ctxInfo?.stanzaId || undefined;

  const explicitCandidates = extractRawTargetCandidates(ctx.msg, ctx.args);
  if (explicitCandidates.length > 0 || !ctx.isGroup) {
    const resolved = await resolveDmOrMentionTarget(ctx);
    if (resolved && (resolved.displayPhone || resolved.primaryJid)) {
      let reasonTokens = [...ctx.args];
      if (
        reasonTokens[0] &&
        (reasonTokens[0].startsWith('@') || /^\+?\d{7,15}$/.test(reasonTokens[0]))
      ) {
        reasonTokens = reasonTokens.slice(1);
      }
      return {
        ...resolved,
        reason: reasonTokens.join(' ').trim(),
        quotedMsgId,
      };
    }
  }

  // Fallback for spaced/formatted numbers like ".ban +92 300 123 4567 spam"
  const raw = ctx.text.trim();
  const spacedMatch = raw.match(/^(\+?[\d][\d\s\-()]{6,22}\d)(?:\s+([\s\S]+))?$/);
  if (spacedMatch) {
    const digits = normalizePhone(spacedMatch[1]);
    if (isValidPhone(digits)) {
      const jid = `${digits}@s.whatsapp.net`;
      return {
        primaryJid: jid,
        candidates: [jid, digits],
        displayPhone: digits,
        reason: (spacedMatch[2] || '').trim(),
        quotedMsgId,
      };
    }
  }

  return null;
}

export const ownerCommands: BotCommand[] = [
  {
    name: 'mode',
    aliases: ['private', 'self'],
    category: 'owner',
    description: 'Bot ko public ya sirf Owner Private mode mein set kare',
    usage: 'mode <public|private|self>',
    ownerOnly: true,
    execute: async (ctx) => {
      const raw = ctx.args[0]?.toLowerCase();
      const target =
        ctx.commandName === 'private' || ctx.commandName === 'self'
          ? 'self'
          : raw === 'private' || raw === 'self'
            ? 'self'
            : raw === 'public'
              ? 'public'
              : null;

      if (!target) {
        const cur = loadConfig().mode;
        const msg = `Current mode: *${cur === 'self' ? 'PRIVATE (Owner Only)' : 'PUBLIC'}*\nUsage: \`${ctx.prefix}mode public\` or \`${ctx.prefix}mode private\``;
        await ctx.reply(msg);
        return msg;
      }
      saveConfig({ mode: target });
      const msg =
        target === 'self'
          ? 'Bot mode updated to *PRIVATE (Owner Only)* — non-owners are blocked from commands while Web Pairing remains open.'
          : 'Bot mode updated to *PUBLIC*.';
      await ctx.reply(msg);
      return msg;
    },
  },
  {
    name: 'setprefix',
    aliases: ['prefix'],
    category: 'owner',
    description: 'Command prefix symbol dynamically change kare',
    usage: 'setprefix <symbol>',
    ownerOnly: true,
    execute: async (ctx) => {
      const nextPrefix = ctx.args[0]?.trim();
      if (!nextPrefix || nextPrefix.length > 3) {
        const msg = `Provide a short prefix symbol (1-3 chars). Current: \`${loadConfig().prefix}\``;
        await ctx.reply(msg);
        return msg;
      }
      saveConfig({ prefix: nextPrefix });
      const msg = `Command prefix changed to \`${nextPrefix}\`. Example: \`${nextPrefix}menu\``;
      await ctx.reply(msg);
      return msg;
    },
  },
  {
    name: 'block',
    aliases: ['blk'],
    category: 'owner',
    description: 'Kisi bhi DM/IB ya user ko WhatsApp par block kare',
    usage: 'block (in DM, reply, @user, or number)',
    ownerOnly: true,
    execute: async (ctx) => {
      const target = await resolveDmOrMentionTarget(ctx);
      if (!target) {
        const msg = `Use \`${ctx.prefix}block\` inside a user's DM/IB, or pass a number/mention.`;
        await ctx.reply(msg);
        return msg;
      }
      if (!ctx.sock || ctx.isSimulated) {
        const msg = `[Simulated Block] Blocked +${target.displayPhone || target.primaryJid}.`;
        await ctx.reply(msg);
        return msg;
      }
      try {
        await ctx.sock.updateBlockStatus(target.primaryJid, 'block');
        logger.security('owner', `Blocked contact +${target.displayPhone || target.primaryJid}`);
        const msg = `Blocked *+${target.displayPhone || jidUserPart(target.primaryJid)}* on WhatsApp.`;
        await ctx.reply(msg);
        return msg;
      } catch (err) {
        const msg = `Block failed: ${(err as Error).message}`;
        await ctx.reply(msg);
        return msg;
      }
    },
  },
  {
    name: 'unblock',
    aliases: ['unblk'],
    category: 'owner',
    description: 'Blocked user ko WhatsApp par unblock kare',
    usage: 'unblock (in DM, reply, @user, or number)',
    ownerOnly: true,
    execute: async (ctx) => {
      const target = await resolveDmOrMentionTarget(ctx);
      if (!target) {
        const msg = `Use \`${ctx.prefix}unblock\` inside a user's DM/IB, or pass a number/mention.`;
        await ctx.reply(msg);
        return msg;
      }
      if (!ctx.sock || ctx.isSimulated) {
        const msg = `[Simulated Unblock] Unblocked +${target.displayPhone || target.primaryJid}.`;
        await ctx.reply(msg);
        return msg;
      }
      try {
        await ctx.sock.updateBlockStatus(target.primaryJid, 'unblock');
        logger.info('owner', `Unblocked contact +${target.displayPhone || target.primaryJid}`);
        const msg = `Unblocked *+${target.displayPhone || jidUserPart(target.primaryJid)}* on WhatsApp.`;
        await ctx.reply(msg);
        return msg;
      } catch (err) {
        const msg = `Unblock failed: ${(err as Error).message}`;
        await ctx.reply(msg);
        return msg;
      }
    },
  },
  {
    name: 'anticall',
    aliases: ['callblock'],
    category: 'owner',
    description: 'Per-DM ya global incoming WhatsApp calls block/allow kare',
    usage: 'anticall <on|off|global on|global off|list>',
    ownerOnly: true,
    execute: async (ctx) => {
      const arg0 = ctx.args[0]?.toLowerCase() || '';
      const arg1 = ctx.args[1]?.toLowerCase() || '';
      const cfg = loadConfig();

      if (arg0 === 'global') {
        if (arg1 === 'on' || arg1 === 'off') {
          const enabled = arg1 === 'on';
          saveConfig({ anticallGlobal: enabled });
          logger.security('anticall', `Global Anti-Call turned ${enabled ? 'ON' : 'OFF'}`);
          const msg = `Global Anti-Call turned *${enabled ? 'ON (All incoming calls rejected)' : 'OFF'}*.`;
          await ctx.reply(msg);
          return msg;
        }
        const msg = `Global Anti-Call is currently *${cfg.anticallGlobal ? 'ON' : 'OFF'}*.\nUsage: \`${ctx.prefix}anticall global on\` or \`${ctx.prefix}anticall global off\``;
        await ctx.reply(msg);
        return msg;
      }

      if (arg0 === 'list') {
        const blocked = anticallStore.listBlocked();
        const lines = [
          `*Anti-Call Status*`,
          `• Global Anti-Call: *${cfg.anticallGlobal ? 'ON' : 'OFF'}*`,
          `• Per-Chat Blocked (${blocked.length}):`,
          ...(blocked.length === 0
            ? ['  _None_']
            : blocked.map((b, i) => `  ${i + 1}. +${b.phone || jidUserPart(b.jid)}`)),
        ];
        const msg = lines.join('\n');
        await ctx.reply(msg);
        return msg;
      }

      if (arg0 === 'on' || arg0 === 'off') {
        // Resolve target if in DM, or if phone/mention provided
        const targetArgs = ctx.args.slice(1);
        const target = await resolveDmOrMentionTarget({ ...ctx, args: targetArgs });
        if (!target) {
          // If typed in a group without target, apply global toggle shortcut cleanly
          if (ctx.isGroup) {
            const enabled = arg0 === 'on';
            saveConfig({ anticallGlobal: enabled });
            const msg = `Global Anti-Call turned *${enabled ? 'ON' : 'OFF'}*.\n_Tip: Run \`${ctx.prefix}anticall on\` inside a private DM/IB to block calls only for that contact._`;
            await ctx.reply(msg);
            return msg;
          }
          const msg = `Usage: \`${ctx.prefix}anticall on\` / \`off\` inside a DM, or \`${ctx.prefix}anticall global on\`.`;
          await ctx.reply(msg);
          return msg;
        }

        if (arg0 === 'on') {
          const entry = anticallStore.blockCaller(target.primaryJid, target.displayPhone);
          logger.security('anticall', `Per-DM Anti-Call enabled for +${entry.phone}`);
          const msg = `Anti-Call *ON* for *+${entry.phone || jidUserPart(entry.jid)}*. Their voice & video calls will be automatically rejected.`;
          await ctx.reply(msg);
          return msg;
        } else {
          anticallStore.unblockCaller(target.candidates);
          logger.info('anticall', `Per-DM Anti-Call disabled for +${target.displayPhone}`);
          const msg = `Anti-Call *OFF* for *+${target.displayPhone || jidUserPart(target.primaryJid)}*. Calls from this contact are now allowed.`;
          await ctx.reply(msg);
          return msg;
        }
      }

      // Inspect current status
      const dmTarget = !ctx.isGroup ? await resolveDmOrMentionTarget(ctx) : null;
      const dmStatus = dmTarget ? anticallStore.isBlocked(dmTarget.candidates) : false;
      const msg = [
        `*Anti-Call Guard*`,
        `• Global Mode: *${cfg.anticallGlobal ? 'ON' : 'OFF'}*`,
        ...(dmTarget
          ? [`• This Chat (+${dmTarget.displayPhone}): *${dmStatus ? 'BLOCKED' : 'ALLOWED'}*`]
          : []),
        '',
        `Usage:`,
        `• \`${ctx.prefix}anticall on\` / \`off\` — Block/allow calls in this IB/DM`,
        `• \`${ctx.prefix}anticall global on\` / \`off\` — Block/allow all incoming calls`,
        `• \`${ctx.prefix}anticall list\` — Show blocked callers`,
      ].join('\n');
      await ctx.reply(msg);
      return msg;
    },
  },
  {
    name: 'broadcast',
    aliases: ['bc'],
    category: 'owner',
    description: 'Active groups/chats mein safe delay ke sath broadcast message bheje',
    usage: 'broadcast <text>',
    ownerOnly: true,
    execute: async (ctx) => {
      const text = ctx.text.trim();
      const cfg = loadConfig();
      if (!text) {
        const msg = `Usage: \`${ctx.prefix}broadcast Important update from ${cfg.botName}\``;
        await ctx.reply(msg);
        return msg;
      }

      if (!ctx.sock || ctx.isSimulated) {
        const sampleDelay = getRandomDelayMs(cfg.broadcastDelayMinMs, cfg.broadcastDelayMaxMs);
        const msg = `[Simulated Broadcast] Safe jitter ${cfg.broadcastDelayMinMs}-${cfg.broadcastDelayMaxMs}ms (sample ${sampleDelay}ms), cap ${cfg.maxBroadcastTargets} targets:\n"${text}"`;
        await ctx.reply(msg);
        return msg;
      }

      const groupsMap = await ctx.sock.groupFetchAllParticipating();
      const allJids = Object.keys(groupsMap);

      if (allJids.length === 0) {
        const msg = 'No active groups found for broadcast.';
        await ctx.reply(msg);
        return msg;
      }

      if (allJids.length > cfg.maxBroadcastTargets) {
        logger.warn(
          'safetyGuard',
          `Broadcast target count (${allJids.length}) exceeded maxBroadcastTargets (${cfg.maxBroadcastTargets}). Capped to prevent spam ban.`
        );
      } else if (allJids.length >= Math.ceil(cfg.maxBroadcastTargets * 0.8)) {
        logger.warn(
          'safetyGuard',
          `Broadcast approaching target cap (${allJids.length}/${cfg.maxBroadcastTargets} groups).`
        );
      }

      const targetJids = allJids.slice(0, cfg.maxBroadcastTargets);
      await ctx.reply(
        `Starting safe broadcast to ${targetJids.length} groups (${cfg.broadcastDelayMinMs}-${cfg.broadcastDelayMaxMs}ms random delay)...`
      );

      let sent = 0;
      for (let i = 0; i < targetJids.length; i += 1) {
        const jid = targetJids[i];
        try {
          await ctx.sock.sendMessage(jid, {
            text: `*${cfg.botName} Broadcast*\n\n${text}`,
          });
          sent += 1;
        } catch (err) {
          logger.warn('broadcast', `Failed sending to ${jid}: ${(err as Error).message}`);
        }
        if (i < targetJids.length - 1) {
          await sleep(getRandomDelayMs(cfg.broadcastDelayMinMs, cfg.broadcastDelayMaxMs));
        }
      }

      const doneMsg = `Broadcast complete: delivered safely to ${sent}/${targetJids.length} groups (cap ${cfg.maxBroadcastTargets}).`;
      await ctx.reply(doneMsg);
      return doneMsg;
    },
  },
  {
    name: 'autoread',
    aliases: ['autoseen', 'autoblue', 'autoviewmsg'],
    category: 'owner',
    description: 'Incoming messages ko auto-seen (blue tick) on/off kare',
    usage: 'autoread <on|off>',
    ownerOnly: true,
    execute: async (ctx) => {
      const arg = ctx.args[0]?.toLowerCase();
      const cfg = loadConfig();
      if (arg !== 'on' && arg !== 'off') {
        const msg = `Auto-Read Messages is currently *${cfg.autoReadMessages ? 'ON' : 'OFF'}*.\nUsage: \`${ctx.prefix}autoread on\` or \`${ctx.prefix}autoread off\``;
        await ctx.reply(msg);
        return msg;
      }
      saveConfig({ autoReadMessages: arg === 'on' });
      const msg = `Auto-Read (Auto-Seen Messages) turned *${arg.toUpperCase()}*.`;
      await ctx.reply(msg);
      return msg;
    },
  },
  {
    name: 'autoview',
    aliases: ['autostatus', 'statusseen', 'autoviewstatus', 'autosview'],
    category: 'owner',
    description: 'WhatsApp statuses ko automatic seen/view karne ka toggle',
    usage: 'autoview <on|off>',
    ownerOnly: true,
    execute: async (ctx) => {
      const arg = ctx.args[0]?.toLowerCase();
      const cfg = loadConfig();
      if (arg !== 'on' && arg !== 'off') {
        const msg = `Auto-Status Seen is currently *${cfg.autoStatusSeen ? 'ON' : 'OFF'}*.\nUsage: \`${ctx.prefix}autoview on\` or \`${ctx.prefix}autoview off\``;
        await ctx.reply(msg);
        return msg;
      }
      saveConfig({ autoStatusSeen: arg === 'on' });
      const msg = `Auto-Status Seen turned *${arg.toUpperCase()}*.`;
      await ctx.reply(msg);
      return msg;
    },
  },
  {
    name: 'autotype',
    aliases: ['autotyping', 'typing'],
    category: 'owner',
    description: 'Har incoming message par automatic typing... show karne ka toggle',
    usage: 'autotype <on|off>',
    ownerOnly: true,
    execute: async (ctx) => {
      const arg = ctx.args[0]?.toLowerCase();
      const cfg = loadConfig();
      if (arg !== 'on' && arg !== 'off') {
        const msg = `Auto-Typing is currently *${cfg.autoTyping ? 'ON' : 'OFF'}*.\nUsage: \`${ctx.prefix}autotype on\` or \`${ctx.prefix}autotype off\``;
        await ctx.reply(msg);
        return msg;
      }
      saveConfig({ autoTyping: arg === 'on' });
      const msg = `Auto-Typing turned *${arg.toUpperCase()}*.`;
      await ctx.reply(msg);
      return msg;
    },
  },
  {
    name: 'autorec',
    aliases: ['autorecord', 'autorecording', 'recording'],
    category: 'owner',
    description: 'Har incoming message par automatic recording audio... show karne ka toggle',
    usage: 'autorec <on|off>',
    ownerOnly: true,
    execute: async (ctx) => {
      const arg = ctx.args[0]?.toLowerCase();
      const cfg = loadConfig();
      if (arg !== 'on' && arg !== 'off') {
        const msg = `Auto-Recording is currently *${cfg.autoRecording ? 'ON' : 'OFF'}*.\nUsage: \`${ctx.prefix}autorec on\` or \`${ctx.prefix}autorec off\``;
        await ctx.reply(msg);
        return msg;
      }
      saveConfig({ autoRecording: arg === 'on' });
      const msg = `Auto-Recording turned *${arg.toUpperCase()}*.`;
      await ctx.reply(msg);
      return msg;
    },
  },
  {
    name: 'opengc',
    aliases: ['ibsend', 'sendopen', 'encrypt', 'locksend', 'autoshare'],
    category: 'owner',
    description: 'Link ya text ko sab Open GCs mein bheje (Admin Anti-Delete Lock ke sath)',
    usage: 'opengc <text / link> (or reply to message)',
    ownerOnly: true,
    execute: async (ctx) => {
      const quoted = ctx.msg ? extractQuotedMessage(ctx.msg) : null;
      const quotedText = quoted ? extractBodyText(quoted).trim() : '';
      const payload = ctx.text.trim() || quotedText;

      if (!payload) {
        const msg = [
          `*Protected Open-GC Dispatch*`,
          `• Send a link/message to ALL Open GCs (auto-reposts if an admin deletes it):`,
          `  \`${ctx.prefix}opengc https://chat.whatsapp.com/...\``,
          `• Auto-forward anything you send in your IB: \`${ctx.prefix}ibpost on\``,
        ].join('\n');
        await ctx.reply(msg);
        return msg;
      }

      if (!ctx.sock || ctx.isSimulated) {
        const msg = `[Simulated Open-GC Lock] Protected message queued for all Open GCs:\n"${payload}"`;
        await ctx.reply(msg);
        return msg;
      }

      const result = await dispatchOpenGcProtectedPost(ctx.sock, payload);
      const msg =
        result.totalOpen === 0
          ? 'No open WhatsApp groups found right now.'
          : `Delivered to *${result.sent}/${result.totalOpen}* Open Group(s) with Anti-Delete Lock (auto-restores if deleted).`;
      await ctx.reply(msg);
      return msg;
    },
  },
  {
    name: 'ibpost',
    aliases: ['ibforward', 'autoopengc'],
    category: 'owner',
    description: 'Apni IB mein likha har link/text automatic sab Open GCs mein bhejne ka toggle',
    usage: 'ibpost <on|off>',
    ownerOnly: true,
    execute: async (ctx) => {
      const arg = ctx.args[0]?.toLowerCase();
      const cfg = loadConfig();
      if (arg !== 'on' && arg !== 'off') {
        const msg = `Auto IB -> Open-GC Forward is currently *${cfg.autoForwardIbToOpenGcs ? 'ON' : 'OFF'}*.\nUsage: \`${ctx.prefix}ibpost on\` or \`${ctx.prefix}ibpost off\``;
        await ctx.reply(msg);
        return msg;
      }
      saveConfig({ autoForwardIbToOpenGcs: arg === 'on' });
      const msg =
        arg === 'on'
          ? 'Auto IB -> Open-GC Forward turned *ON*! Any link or text you send in your bot IB will automatically go to all Open GCs with Anti-Delete Lock.'
          : 'Auto IB -> Open-GC Forward turned *OFF*.';
      await ctx.reply(msg);
      return msg;
    },
  },
  {
    name: 'autoreact',
    aliases: ['reactauto', 'smartreact'],
    category: 'owner',
    description: 'All-in-One Smart Auto-React: message ke mood aur media ke hisab se exact emoji reaction lagaye',
    usage: 'autoreact <on|off>',
    ownerOnly: true,
    execute: async (ctx) => {
      const arg = ctx.args[0]?.toLowerCase();
      const cfg = loadConfig();
      if (arg !== 'on' && arg !== 'off') {
        const msg = `All-in-One Smart Auto-React is currently *${cfg.autoReact ? 'ON' : 'OFF'}*.\nUsage: \`${ctx.prefix}autoreact on\` or \`${ctx.prefix}autoreact off\``;
        await ctx.reply(msg);
        return msg;
      }
      saveConfig({ autoReact: arg === 'on' });
      const msg = `All-in-One Smart Auto-React turned *${arg.toUpperCase()}*${arg === 'on' ? ' (reactions now match message mood, salam/dua, funny, love, sad, questions, links & media)' : ''}.`;
      await ctx.reply(msg);
      return msg;
    },
  },
  {
    name: 'ai',
    aliases: ['gpt', 'assistant', 'chatbot'],
    category: 'owner',
    description: 'Jis group mein .ai on kare sirf wahan har sawal ka automatic reply kare, ya direct sawal puchhe',
    usage: 'ai <on|off|status|setkey|global on|global off|your question>',
    execute: async (ctx) => {
      const arg0 = ctx.args[0]?.toLowerCase();
      const arg1 = ctx.args[1]?.toLowerCase();
      const cfg = loadConfig();

      if (arg0 === 'setkey' || arg0 === 'key') {
        if (!ctx.isActivePairedUser) {
          const msg = `⛔ Restricted Owner Command: \`${ctx.prefix}ai setkey\` can only be executed by the user who has actively paired this bot.`;
          await ctx.reply(msg);
          return msg;
        }
        const rawKeyArg = (ctx.args[1] || '').trim();
        if (!rawKeyArg || rawKeyArg.toLowerCase() === 'status') {
          await vipStore.refreshRuntimeApiKeysLive();
          const dbKey = vipStore.getRuntimeApiKeys().groqApiKey;
          const preview = maskApiKeyPreview(dbKey || process.env.GROQ_API_KEY);
          const source = dbKey ? 'Database Override' : process.env.GROQ_API_KEY ? 'Server Environment' : 'Not Set';
          const msg = `🔑 *Groq AI API Key*\n• Status: \`${preview}\` (${source})\n• Update: \`${ctx.prefix}ai setkey <GROQ_API_KEY>\`\n• Reset to env: \`${ctx.prefix}ai setkey clear\``;
          await ctx.reply(msg);
          return msg;
        }
        if (rawKeyArg.toLowerCase() === 'clear' || rawKeyArg.toLowerCase() === 'reset') {
          await vipStore.setRuntimeApiKeysAndPersist({ groqApiKey: null });
          const msg = `🔑 Cleared DB-saved Groq API key override.`;
          await ctx.reply(msg);
          return msg;
        }
        if (!rawKeyArg.startsWith('gsk_') || rawKeyArg.length < 20) {
          const msg = `❌ Unrecognized Groq API key format. Keys start with \`gsk_...\`.`;
          await ctx.reply(msg);
          return msg;
        }
        const savedGroq = await vipStore.setRuntimeApiKeysAndPersist({ groqApiKey: rawKeyArg });
        const msg = `✅ *Groq AI API Key Saved Securely on Server*\n• Key: \`${maskApiKeyPreview(rawKeyArg)}\`\n• Stored in ${savedGroq.persistence.persistedToMongo ? 'MongoDB + Live Memory' : 'persistent server database'}.`;
        await ctx.reply(msg);
        return msg;
      }

      if (
        arg0 === 'text' ||
        arg0 === 'text_only' ||
        arg0 === 'voice' ||
        arg0 === 'voice_only' ||
        arg0 === 'both'
      ) {
        if (!ctx.isActivePairedUser) {
          const msg = `⛔ Restricted Owner Command: \`${ctx.prefix}ai ${arg0}\` can only be executed by the user who has actively paired this bot.`;
          await ctx.reply(msg);
          return msg;
        }
        const nextMode =
          arg0 === 'text' || arg0 === 'text_only'
            ? 'text_only'
            : arg0 === 'voice' || arg0 === 'voice_only'
              ? 'voice_only'
              : 'both';
        const updated = saveConfig({ jarvisOutputMode: nextMode });
        const label =
          updated.jarvisOutputMode === 'text_only'
            ? 'Text Output Only'
            : updated.jarvisOutputMode === 'voice_only'
              ? 'Voice Output Only'
              : 'Both Text & Voice';
        const msg = `🎙️ *Fadi King Assistant Output Mode Updated*\n• Output Mode: *${label}* (persisted in database)`;
        await ctx.reply(msg);
        return msg;
      }

      if (arg0 === 'global' || arg0 === 'ib') {
        if (!ctx.isActivePairedUser) {
          const msg = `⛔ Restricted Owner Command: \`${ctx.prefix}ai ${arg0}\` can only be executed by the user who has actively paired this bot.`;
          await ctx.reply(msg);
          return msg;
        }
        if (arg1 === 'on' || arg1 === 'off') {
          const enabled = arg1 === 'on';
          saveConfig({ ibAssistantEnabled: enabled, aiEnabled: enabled });
          const msg = `🤖 *Fadi King IB Assistant turned ${arg1.toUpperCase()}*\n• Scope: All users in Private IB only (groups remain strictly separate).`;
          await ctx.reply(msg);
          return msg;
        }
        const msg = `🤖 *Fadi King IB Assistant:* *${cfg.ibAssistantEnabled ? 'ON' : 'OFF'}*\nUsage: \`${ctx.prefix}ai ib on\` / \`off\``;
        await ctx.reply(msg);
        return msg;
      }

      if (arg0 === 'on' || arg0 === 'off') {
        const enabled = arg0 === 'on';
        if (ctx.isGroup) {
          if (!ctx.isActivePairedUser) {
            const msg = `⛔ Restricted Owner Command: Toggling \`${ctx.prefix}ai ${arg0}\` can only be executed by the user who has actively paired this bot.`;
            await ctx.reply(msg);
            return msg;
          }
          vipStore.updateGroupConfig(ctx.chatId, { aiEnabled: enabled });
          const missingKeyNote =
            enabled && !isGroqConfigured()
              ? '\n⚠️ _Note: Server GROQ_API_KEY is not configured yet, so assistant replies will stay paused until configured._'
              : '';
          const msg = enabled
            ? `🤖 *Fadi King Group Assistant: ON*\nActive *only in this group*! I will reply politely in Pakistani Urdu and assist members with answers, DPs, logos, and images.\n_(Use \`${ctx.prefix}ai off\` to disable)_${missingKeyNote}`
            : `🤖 *Fadi King Group Assistant: OFF*\nAutomatic replies have been disabled for this group.`;
          await ctx.reply(msg);
          return msg;
        }

        if (!ctx.isActivePairedUser) {
          const msg = `⛔ Restricted Owner Command: IB \`${ctx.prefix}ai ${arg0}\` can only be executed by the user who has actively paired this bot.`;
          await ctx.reply(msg);
          return msg;
        }
        saveConfig({ ibAssistantEnabled: enabled, aiEnabled: enabled });
        const msg = enabled
          ? `🤖 *Fadi King IB Assistant: ON*\nActive *only in Private IB* for all IB users (unactivated groups remain completely silent).`
          : `🤖 *Fadi King IB Assistant: OFF*\nAutomatic replies in Private IB are now paused.`;
        await ctx.reply(msg);
        return msg;
      }

      const quotedMsg = ctx.msg ? extractQuotedMessage(ctx.msg) : null;
      const quotedText = quotedMsg ? extractBodyText(quotedMsg).trim() : '';

      if ((!ctx.text.trim() || arg0 === 'status') && !quotedMsg) {
        if (ctx.isGroup) {
          const groupCfg = vipStore.getGroupConfig(ctx.chatId);
          const msg = `🤖 *Fadi King Group Assistant:* *${groupCfg.aiEnabled ? 'ON' : 'OFF'}* (sirf is group ke liye)\n• On karein: \`${ctx.prefix}ai on\`\n• Off karein: \`${ctx.prefix}ai off\`\n• Direct sawal: \`${ctx.prefix}ai <question>\``;
          await ctx.reply(msg);
          return msg;
        }
        const msg = `🤖 *Fadi King IB Assistant:* *${cfg.ibAssistantEnabled ? 'ON' : 'OFF'}*\n• On/Off: \`${ctx.prefix}ai on\` / \`${ctx.prefix}ai off\`\n• Direct sawal: \`${ctx.prefix}ai <question>\``;
        await ctx.reply(msg);
        return msg;
      }

      let imageBuffer: Buffer | undefined;
      let imageMimeType: string | undefined;
      if (ctx.sock && !ctx.isSimulated && quotedMsg && !isViewOnceMediaMessage(quotedMsg)) {
        const innerQuoted = unwrapViewOnce(quotedMsg) || quotedMsg;
        if (innerQuoted?.imageMessage) {
          try {
            imageBuffer = await downloadMessageMedia(ctx.sock, {
              key: ctx.msg!.key,
              message: innerQuoted,
            });
            imageMimeType = innerQuoted.imageMessage.mimetype || 'image/jpeg';
          } catch {
            // Fall back to text-only if media download fails
          }
        }
      }

      try {
        const cleanQuery = ctx.text.trim();
        const imageIntent = cleanQuery ? await detectAndParseImageIntent(cleanQuery) : null;
        if (imageIntent?.shouldGenerate) {
          const pngBuffer = await generateCustomVisualPng({
            kind: imageIntent.kind,
            userPrompt: cleanQuery,
            visualPrompt: imageIntent.visualPrompt,
            titleText: imageIntent.titleText,
            subtitleText: imageIntent.subtitleText,
            primaryColor: imageIntent.primaryColor,
            accentColor: imageIntent.accentColor,
          });
          const caption = sanitizePersonaText(imageIntent.urduIntro);
          if (ctx.sock && !ctx.isSimulated) {
            await ctx.sock.sendMessage(
              ctx.chatId,
              { image: pngBuffer, caption },
              { quoted: ctx.msg ?? undefined }
            );
          } else {
            await ctx.reply(caption);
          }
          return caption;
        }

        const rawAnswer = await generateAiChatReply(cleanQuery, {
          senderName: ctx.pushName,
          quotedText: quotedText || undefined,
          imageBuffer,
          imageMimeType,
        });
        const finalAnswer = appendFadiKingPromoIfRelevant(
          sanitizePersonaText(rawAnswer),
          cleanQuery
        );
        await ctx.reply(finalAnswer);
        return finalAnswer;
      } catch (err) {
        const msg = `Assistant Error: ${(err as Error).message}`;
        await ctx.reply(msg);
        return msg;
      }
    },
  },
  {
    name: 'restart',
    aliases: ['reboot'],
    category: 'owner',
    description: 'Bot connection aur socket ko clean restart kare',
    usage: 'restart',
    ownerOnly: true,
    execute: async (ctx) => {
      const msg = `Restarting ${loadConfig().botName} socket cleanly...`;
      await ctx.reply(msg);
      setTimeout(() => {
        void import('../handlers/connection.ts').then((m) => m.restartMainBot());
      }, 600);
      return msg;
    },
  },
  {
    name: 'online',
    aliases: ['alwaysonline', 'onlinealways', 'keepavailable'],
    category: 'owner',
    description: 'Bot WhatsApp account ko hamesha Online (available) rakhne ka persistent toggle',
    usage: 'online <on|off>',
    ownerOnly: true,
    execute: async (ctx) => {
      const arg = ctx.args[0]?.toLowerCase();
      const cfg = loadConfig();
      if (arg !== 'on' && arg !== 'off') {
        const msg = `Always Online is currently *${cfg.alwaysOnline ? 'ON' : 'OFF'}*.\nUsage: \`${ctx.prefix}online on\` or \`${ctx.prefix}online off\``;
        await ctx.reply(msg);
        return msg;
      }
      const enabled = arg === 'on';
      saveConfig({
        alwaysOnline: enabled,
      });
      await applyAlwaysOnlinePresenceAcrossSockets(enabled);
      const msg = enabled
        ? `🟢 *Always Online turned ON* — account presence will stay *available* across restarts.`
        : `⚪ *Always Online turned OFF* — presence updated back to normal.`;
      await ctx.reply(msg);
      return msg;
    },
  },
  {
    name: 'clearchat',
    aliases: ['wipechat', 'clearmessages'],
    category: 'owner',
    description: 'Current chat ya group ki messages WhatsApp account se clear kare (Baileys chatModify)',
    usage: 'clearchat',
    ownerOnly: true,
    execute: async (ctx) => {
      if (!ctx.sock || ctx.isSimulated) {
        const msg = `[Simulated] Cleared message history for chat ${ctx.chatId}.`;
        await ctx.reply(msg);
        return msg;
      }
      try {
        const tsNum = Number(ctx.msg?.messageTimestamp || Math.floor(Date.now() / 1000)) || Math.floor(Date.now() / 1000);
        const msgKey = {
          remoteJid: ctx.chatId,
          id: ctx.msg?.key?.id || `CLEAR_${Date.now()}`,
          fromMe: Boolean(ctx.msg?.key?.fromMe),
          ...(ctx.isGroup && !ctx.msg?.key?.fromMe
            ? { participant: ctx.msg?.key?.participant || ctx.senderJid }
            : {}),
        };
        await ctx.sock.chatModify(
          {
            clear: true,
            lastMessages: [
              {
                key: msgKey,
                messageTimestamp: tsNum,
              },
            ],
          },
          ctx.chatId
        );
        const msg = `🧹 *Chat Cleared* for \`${ctx.chatId}\`.`;
        await ctx.reply(msg);
        return msg;
      } catch (err) {
        const msg = `Failed to clear chat: ${(err as Error).message}`;
        await ctx.reply(msg);
        return msg;
      }
    },
  },
  {
    name: 'blocklist',
    aliases: ['blocked', 'blklist'],
    category: 'owner',
    description: 'WhatsApp account par tamam blocked contacts ki formatted list dikhaye',
    usage: 'blocklist',
    ownerOnly: true,
    execute: async (ctx) => {
      if (!ctx.sock || ctx.isSimulated) {
        const msg = `[Simulated] Blocked Contacts List (0 total).`;
        await ctx.reply(msg);
        return msg;
      }
      try {
        const rawList = await ctx.sock.fetchBlocklist();
        const jids = Array.from(
          new Set(
            (rawList || []).filter((j): j is string => typeof j === 'string' && j.trim().length > 0)
          )
        );
        if (jids.length === 0) {
          const msg = `📛 *WhatsApp Blocklist*\nNo blocked contacts on this account.`;
          await ctx.reply(msg);
          return msg;
        }

        const formatted: string[] = [];
        for (let i = 0; i < jids.length; i += 1) {
          let bare = normalizeBareJid(jids[i]);
          if (isLidUser(bare) && ctx.sock.signalRepository?.lidMapping?.getPNForLID) {
            try {
              const pn = await ctx.sock.signalRepository.lidMapping.getPNForLID(bare);
              if (pn) bare = normalizeBareJid(pn);
            } catch {
              // Keep original JID if LID lookup unavailable
            }
          }
          const user = jidUserPart(bare);
          const label = bare.endsWith('@s.whatsapp.net') ? `+${normalizePhone(user)}` : bare;
          formatted.push(`${i + 1}. ${label}`);
        }

        const msg = [
          `📛 *WhatsApp Blocklist (${formatted.length})*`,
          ...formatted.slice(0, 80),
          ...(formatted.length > 80 ? [`...and ${formatted.length - 80} more.`] : []),
        ].join('\n');
        await ctx.reply(msg);
        return msg;
      } catch (err) {
        const msg = `Failed to fetch blocklist: ${(err as Error).message}`;
        await ctx.reply(msg);
        return msg;
      }
    },
  },
  {
    name: 'ban',
    aliases: ['banuser', 'botban'],
    category: 'owner',
    description:
      'Number ya user ko ban kare aur Admin Panel mein add ki gayi multiple Ban reports automatic lagaye',
    usage: 'ban <@user|number|reply> [reason] | .ban list',
    ownerOnly: true,
    execute: async (ctx) => {
      if (ctx.args[0]?.toLowerCase() === 'list') {
        const banned = vipStore.listBannedUsers();
        if (banned.length === 0) {
          const msg = `🚫 *Banned Bot Users (0)*\nNo users are currently banned from bot commands.`;
          await ctx.reply(msg);
          return msg;
        }
        const lines = [
          `🚫 *Banned Bot Users (${banned.length})*`,
          ...banned.slice(0, 60).map(
            (b, i) =>
              `${i + 1}. +${b.number}${b.reason ? ` — _${b.reason}_` : ''} (${b.bannedAt.slice(0, 10)})`
          ),
        ];
        const msg = lines.join('\n');
        await ctx.reply(msg);
        return msg;
      }

      const target = await resolveBanOrUnbanInput(ctx);
      if (!target || (!target.displayPhone && !target.primaryJid)) {
        const msg = `Mention a user, reply to their message, or enter a number.\nUsage: \`${ctx.prefix}ban 923001234567\` or \`${ctx.prefix}ban @user reason\` or \`${ctx.prefix}ban list\``;
        await ctx.reply(msg);
        return msg;
      }

      const cfg = loadConfig();
      const ownerClean = normalizePhone(cfg.ownerNumber);
      const targetNum = target.displayPhone || normalizePhone(jidUserPart(target.primaryJid));
      const botParts = ctx.sock
        ? (await getBotJids(ctx.sock)).map((j) => normalizePhone(jidUserPart(j)))
        : [];

      if (
        (ownerClean && targetNum === ownerClean) ||
        vipStore.isOwner(targetNum) ||
        (targetNum && botParts.includes(targetNum))
      ) {
        const msg = 'Cannot ban or report the Bot Owner or the Bot itself.';
        await ctx.reply(msg);
        return msg;
      }

      const entry = vipStore.banUser({
        number: targetNum || jidUserPart(target.primaryJid),
        jid: target.primaryJid,
        reason: target.reason || undefined,
        bannedBy: ctx.senderNumber,
      });

      const reportLog = await executeMultiReport({
        sock: ctx.sock,
        type: 'ban',
        targetNumber: entry.number,
        targetJid: target.primaryJid,
        reason: entry.reason,
        triggeredBy: ctx.senderNumber || 'owner',
        chatId: ctx.chatId,
        isGroup: ctx.isGroup,
        quotedMsgId: target.quotedMsgId,
        isSimulated: ctx.isSimulated,
      });

      const settings = reportStore.getSettings();
      const lines = [
        `🚫 *Ban & Multi-Report Executed*`,
        `• Target: +${entry.number}`,
        ...(entry.reason ? [`• Reason: ${entry.reason}`] : []),
        `• Bot Status: Persisted in bot ban list`,
        `• Admin Ban Reports Fired: *${reportLog.totalReportsFired}* (${reportLog.templateCount} template${reportLog.templateCount === 1 ? '' : 's'} × ${settings.banRepeatCount}x)`,
        `• WhatsApp Action: ${reportLog.blockActionStatus}${
          reportLog.spamStanzasAttempted > 0
            ? ` · Spam IQ ${reportLog.spamStanzasAccepted}/${reportLog.spamStanzasAttempted}`
            : ''
        }`,
        ...(reportLog.emailsAttempted > 0
          ? [
              `• Support Emails: ${reportLog.emailsSent}/${reportLog.emailsAttempted}${
                reportLog.emailError ? ` (${reportLog.emailError})` : ''
              }`,
            ]
          : []),
      ];

      if (reportLog.totalReportsFired === 0) {
        lines.push(
          '',
          `ℹ️ _No Ban reports added in Admin Panel yet. Open Admin Panel → Ban / Unban Reports to paste your reports._`
        );
      } else if (settings.echoReportsInChat && reportLog.appliedReports.length > 0) {
        lines.push('', `📋 *Applied Ban Reports:*`);
        const maxPreview = Math.min(reportLog.appliedReports.length, 5);
        for (let i = 0; i < maxPreview; i += 1) {
          const r = reportLog.appliedReports[i];
          const snippet = r.body.length > 260 ? `${r.body.slice(0, 260)}...` : r.body;
          lines.push(`*${i + 1}. ${r.title}:*\n${snippet}`);
        }
        if (reportLog.appliedReports.length > maxPreview) {
          lines.push(`_...and ${reportLog.appliedReports.length - maxPreview} more report(s) applied._`);
        }
      }

      const text = lines.join('\n');
      logger.security(
        'owner',
        `Banned +${entry.number} & executed ${reportLog.totalReportsFired} report(s)`
      );

      if (ctx.sock && !ctx.isSimulated && target.primaryJid && ctx.isGroup) {
        await ctx.sock.sendMessage(
          ctx.chatId,
          { text, mentions: [target.primaryJid] },
          { quoted: ctx.msg ?? undefined }
        );
      } else {
        await ctx.reply(text);
      }
      return text;
    },
  },
  {
    name: 'unban',
    aliases: ['unbanuser', 'botunban'],
    category: 'owner',
    description:
      'Kisi bhi banned number par Admin Panel mein add ki gayi multiple Unban reports lagaye aur bot ban list se remove kare',
    usage: 'unban <@user|number|reply> [note]',
    ownerOnly: true,
    execute: async (ctx) => {
      const target = await resolveBanOrUnbanInput(ctx);

      if (!target || (!target.displayPhone && !target.primaryJid)) {
        const msg = `Mention a user, reply to their message, or enter a number.\nUsage: \`${ctx.prefix}unban 923001234567\` or \`${ctx.prefix}unban @user\``;
        await ctx.reply(msg);
        return msg;
      }

      const candidates = Array.from(
        new Set([target.displayPhone, target.primaryJid, ...target.candidates].filter(Boolean))
      );
      const removed = vipStore.unbanUser(candidates);
      const label = removed?.number || target.displayPhone || jidUserPart(target.primaryJid);

      const reportLog = await executeMultiReport({
        sock: ctx.sock,
        type: 'unban',
        targetNumber: label,
        targetJid: target.primaryJid,
        reason: target.reason || undefined,
        triggeredBy: ctx.senderNumber || 'owner',
        chatId: ctx.chatId,
        isGroup: ctx.isGroup,
        quotedMsgId: target.quotedMsgId,
        isSimulated: ctx.isSimulated,
      });

      const settings = reportStore.getSettings();
      const lines = [
        `✅ *Unban Multi-Report Executed*`,
        `• Target: +${label}`,
        `• Bot Ban List: ${
          removed
            ? 'Removed from local bot ban list'
            : 'Not in local bot list (Unban reports applied)'
        }`,
        `• Admin Unban Reports Fired: *${reportLog.totalReportsFired}* (${reportLog.templateCount} template${reportLog.templateCount === 1 ? '' : 's'} × ${settings.unbanRepeatCount}x)`,
        `• WhatsApp Action: ${reportLog.blockActionStatus}`,
        ...(reportLog.emailsAttempted > 0
          ? [
              `• Support Emails: ${reportLog.emailsSent}/${reportLog.emailsAttempted}${
                reportLog.emailError ? ` (${reportLog.emailError})` : ''
              }`,
            ]
          : []),
      ];

      if (reportLog.totalReportsFired === 0) {
        lines.push(
          '',
          `ℹ️ _No Unban reports added in Admin Panel yet. Open Admin Panel → Ban / Unban Reports to paste your unban reports._`
        );
      } else if (settings.echoReportsInChat && reportLog.appliedReports.length > 0) {
        lines.push('', `📋 *Applied Unban Reports:*`);
        const maxPreview = Math.min(reportLog.appliedReports.length, 5);
        for (let i = 0; i < maxPreview; i += 1) {
          const r = reportLog.appliedReports[i];
          const snippet = r.body.length > 260 ? `${r.body.slice(0, 260)}...` : r.body;
          lines.push(`*${i + 1}. ${r.title}:*\n${snippet}`);
        }
        if (reportLog.appliedReports.length > maxPreview) {
          lines.push(`_...and ${reportLog.appliedReports.length - maxPreview} more unban report(s) applied._`);
        }
      }

      const text = lines.join('\n');
      logger.info(
        'owner',
        `Unban reports executed for +${label} (${reportLog.totalReportsFired} report(s))`
      );

      if (ctx.sock && !ctx.isSimulated && target.primaryJid && ctx.isGroup) {
        await ctx.sock.sendMessage(
          ctx.chatId,
          { text, mentions: [target.primaryJid] },
          { quoted: ctx.msg ?? undefined }
        );
      } else {
        await ctx.reply(text);
      }
      return text;
    },
  },
  {
    name: 'antivirus',
    aliases: ['anticrash', 'antibug', 'zeroday', 'crashshield'],
    category: 'owner',
    ownerOnly: true,
    description: 'Zero-Day Crash, Invisible Unicode Bomb & Anti-Virus Shield control aur blacklist manage kare',
    usage: 'antivirus <on|off|global on|global off|list|unblock @user>',
    execute: async (ctx) => {
      const arg0 = ctx.args[0]?.toLowerCase() || '';
      const arg1 = ctx.args[1]?.toLowerCase() || '';
      const cfg = loadConfig();

      if (arg0 === 'global') {
        if (!ctx.isActivePairedUser) {
          const msg = `⛔ Restricted Owner Command: \`${ctx.prefix}antivirus global\` can only be executed by the user who has actively paired this bot.`;
          await ctx.reply(msg);
          return msg;
        }
        if (arg1 === 'on' || arg1 === 'off') {
          const enabled = arg1 === 'on';
          saveConfig({ antiVirusGlobal: enabled });
          logger.security('crashGuard', `Global Anti-Virus & Zero-Day Shield turned ${enabled ? 'ON' : 'OFF'}`);
          const msg = `🛡️ *Global Anti-Virus & Zero-Day Shield turned ${enabled ? 'ON' : 'OFF'}*\n• Owner & VIP Private IBs remain protected and attackers are auto-blacklisted.`;
          await ctx.reply(msg);
          return msg;
        }
        const msg = `Global Anti-Virus Shield is *${cfg.antiVirusGlobal ? 'ON' : 'OFF'}*.\nUsage: \`${ctx.prefix}antivirus global on\` / \`off\``;
        await ctx.reply(msg);
        return msg;
      }

      if (arg0 === 'list' || arg0 === 'threats' || arg0 === 'incidents') {
        if (!ctx.isActivePairedUser) {
          const msg = `⛔ Restricted Owner Command: \`${ctx.prefix}antivirus ${arg0}\` can only be executed by the user who has actively paired this bot.`;
          await ctx.reply(msg);
          return msg;
        }
        const blocked = crashGuardStore.listBlacklist();
        const incidents = crashGuardStore.listIncidents(10);
        const lines = [
          `🛡️ *Anti-Virus Threat Blacklist (${blocked.length})*`,
          ...(blocked.length === 0
            ? ['  _No blacklisted crash attackers right now._']
            : blocked
                .slice(0, 30)
                .map(
                  (b, i) =>
                    `  ${i + 1}. +${b.number} — *${b.categories.join(', ')}* (${b.hits}x · ${b.blockedAt.slice(0, 10)})`
                )),
          ...(incidents.length > 0
            ? [
                '',
                `📋 *Recent Neutralized Attacks (${incidents.length}):*`,
                ...incidents
                  .slice(0, 5)
                  .map(
                    (inc) =>
                      `  • [${inc.scope.toUpperCase()}] +${inc.attackerNumber}: ${inc.categories.join(', ')}`
                  ),
              ]
            : []),
        ];
        const msg = lines.join('\n');
        await ctx.reply(msg);
        return msg;
      }

      if (arg0 === 'unblock' || arg0 === 'unban' || arg0 === 'remove' || arg0 === 'clear') {
        if (!ctx.isActivePairedUser) {
          const msg = `⛔ Restricted Owner Command: \`${ctx.prefix}antivirus ${arg0}\` can only be executed by the user who has actively paired this bot.`;
          await ctx.reply(msg);
          return msg;
        }
        const subArgs = ctx.args.slice(1);
        const target = await resolveDmOrMentionTarget({ ...ctx, args: subArgs });
        if (!target) {
          const msg = `Mention a user, reply, or pass a number.\nUsage: \`${ctx.prefix}antivirus unblock @user\``;
          await ctx.reply(msg);
          return msg;
        }
        const candidates = Array.from(
          new Set([target.displayPhone, target.primaryJid, ...target.candidates].filter(Boolean))
        );
        const removed = crashGuardStore.removeFromBlacklist(candidates);
        vipStore.unbanUser(candidates);
        anticallStore.unblockCaller(candidates);
        if (ctx.sock && !ctx.isSimulated && target.primaryJid) {
          await ctx.sock.updateBlockStatus(target.primaryJid, 'unblock').catch(() => {});
        }
        const label = removed?.number || target.displayPhone || jidUserPart(target.primaryJid);
        const msg = removed
          ? `✅ *Removed from Anti-Virus Blacklist:* +${label} has been unblacklisted & unblocked.`
          : `ℹ️ +${label} was not in the Anti-Virus blacklist (WhatsApp unblock attempted).`;
        await ctx.reply(msg);
        return msg;
      }

      if (arg0 === 'on' || arg0 === 'off') {
        const enabled = arg0 === 'on';
        if (ctx.isGroup) {
          if (!ctx.isActivePairedUser) {
            const msg = '⛔ Restricted Owner Command: Only the user who actively paired this bot can toggle Anti-Virus Crash Shield.';
            await ctx.reply(msg);
            return msg;
          }
          let activatorJid = '';
          if (enabled) {
            if (isValidPhone(ctx.senderNumber)) {
              activatorJid = `${ctx.senderNumber}@s.whatsapp.net`;
            } else if (
              ctx.senderJid &&
              isLidUser(ctx.senderJid) &&
              ctx.sock &&
              !ctx.isSimulated &&
              ctx.sock.signalRepository?.lidMapping?.getPNForLID
            ) {
              try {
                const pn = await ctx.sock.signalRepository.lidMapping.getPNForLID(
                  normalizeBareJid(ctx.senderJid)
                );
                const cleanPn = normalizePhone(jidUserPart(pn));
                if (isValidPhone(cleanPn)) activatorJid = `${cleanPn}@s.whatsapp.net`;
              } catch {
                // Ignore LID mapping miss
              }
            }
            if (!activatorJid && ctx.sock && !ctx.isSimulated) {
              try {
                const meta = await getCachedGroupMetadata(ctx.sock, ctx.chatId);
                const senderP = findParticipant(
                  meta.participants,
                  ctx.senderCandidates || [ctx.senderJid]
                );
                const pPhone = normalizePhone(jidUserPart(senderP?.phoneNumber || senderP?.id));
                if (isValidPhone(pPhone)) activatorJid = `${pPhone}@s.whatsapp.net`;
              } catch {
                // Ignore group metadata lookup failure
              }
            }
            if (!activatorJid) {
              activatorJid = normalizeBareJid(ctx.senderJid);
            }
          }

          vipStore.updateGroupConfig(ctx.chatId, {
            antiVirus: enabled,
            antiVirusActivatedBy: enabled ? activatorJid : '',
          });
          const activatorLabel = activatorJid ? `+${jidUserPart(activatorJid)}` : 'you';
          const msg = enabled
            ? `🛡️ *Group Anti-Virus & Zero-Day Shield turned ON!*\nInvisible unicode bombs, malformed protobuf crashes, and exploit payloads will be neutralized, with attackers kicked & blacklisted.\n• Private Alerts: Sent only to *${activatorLabel}*`
            : `⚪ *Group Anti-Virus Shield turned OFF* for this group.`;
          await ctx.reply(msg);
          return msg;
        }

        if (!ctx.isActivePairedUser) {
          const msg = `⛔ Restricted Owner Command: Global \`${ctx.prefix}antivirus ${arg0}\` can only be executed by the user who has actively paired this bot.`;
          await ctx.reply(msg);
          return msg;
        }
        saveConfig({ antiVirusGlobal: enabled });
        const msg = `🛡️ *Global Anti-Virus & Zero-Day Shield turned ${arg0.toUpperCase()}*.`;
        await ctx.reply(msg);
        return msg;
      }

      const blacklistedCount = crashGuardStore.listBlacklist().length;
      const recentCount = crashGuardStore.listIncidents(50).length;
      const groupCfg = ctx.isGroup ? vipStore.getGroupConfig(ctx.chatId) : null;
      const msg = [
        `🛡️ *Anti-Virus & Zero-Day Crash Protection*`,
        `• Global / DM Shield: *${cfg.antiVirusGlobal ? 'ON' : 'OFF'}*`,
        `• Owner & VIP IB Shield: *ACTIVE (Always Protected)*`,
        ...(groupCfg ? [`• This Group Shield: *${groupCfg.antiVirus ? 'ON' : 'OFF'}*`] : []),
        `• Blacklisted Attackers: *${blacklistedCount}*`,
        `• Neutralized Attacks Logged: *${recentCount}*`,
        '',
        `Usage:`,
        `• \`${ctx.prefix}antivirus on\` / \`off\` — Toggle in current group (or global for Owner DM)`,
        `• \`${ctx.prefix}antivirus global on\` / \`off\` — Toggle global shield`,
        `• \`${ctx.prefix}antivirus list\` — View blacklisted attackers & incidents`,
        `• \`${ctx.prefix}antivirus unblock @user\` — Unblacklist & unblock a user`,
      ].join('\n');
      await ctx.reply(msg);
      return msg;
    },
  },
  {
    name: 'fadiassistant',
    aliases: ['jarvis', 'jarvisai', 'femaleai'],
    category: 'owner',
    ownerOnly: true,
    description: 'Fadi King Digital Assistant (Pakistani Urdu text + female voice) aur Voice ID live manage karein',
    usage: 'jarvis <on|off|voice <ID|list|preset>|addvoice <ID> [name]|text|voice|both|status>',
    execute: async (ctx) => {
      if (!ctx.isActivePairedUser) {
        const msg = `⛔ Restricted Owner Command: This assistant command can only be executed by the user who has actively paired this bot.`;
        await ctx.reply(msg);
        return msg;
      }

      const rawArg0 = (ctx.args[0] || '').trim();
      const rawArg1 = (ctx.args[1] || '').trim();
      const arg = rawArg0.toLowerCase();
      const arg1 = rawArg1.toLowerCase();
      const cfg = loadConfig();

      const formatModeLabel = (mode: string) =>
        mode === 'text_only'
          ? 'Text Output Only'
          : mode === 'voice_only'
            ? 'Voice Output Only'
            : 'Both Text & Voice';

      const applyVoiceIdLive = async (rawTarget: string, labelArgs: string[]): Promise<string> => {
        const cleanTarget = rawTarget.trim().replace(/^['"]|['"]$/g, '');
        const lowerTarget = cleanTarget.toLowerCase();

        if (!cleanTarget || lowerTarget === 'list' || lowerTarget === 'voices') {
          await vipStore.refreshRuntimeApiKeysLive();
          const summaryNow = getJarvisStatusSummary();
          const saved = vipStore.listSavedVoiceIds();
          const savedLines = saved.map(
            (v, idx) =>
              `${idx + 1}. \`${v.id}\` — *${v.label}*${v.id === summaryNow.voiceId ? ' *(ACTIVE LIVE)*' : ''}`
          );
          const presetLines = FEMALE_VOICE_PRESETS.map(
            (p) =>
              `• \`${p.id}\` — *${p.characterName}*${p.isVideoStyle ? ' [Video Style]' : ''} (\`${p.elevenLabsId}\`)`
          );
          const msg = [
            `🎙️ *JARVIS Auto-Reply Voice IDs & Characters (Live Switcher)*`,
            `• JARVIS Auto-Reply Voice: \`${summaryNow.jarvisVoiceId}\` (${summaryNow.jarvisVoiceIdSource})`,
            `• Command Mode (.voicechg/.tts) Voice: \`${summaryNow.voiceId}\` (${summaryNow.voiceIdSource})`,
            '',
            `*Saved Voice IDs / Characters:*`,
            ...savedLines,
            '',
            `*Built-in Voice Characters:*`,
            ...presetLines,
            '',
            `*How to Add, Edit, or Change Live:*`,
            `• Add / Switch ID: \`${ctx.prefix}jarvis voice <VOICE_ID> [Character Name]\``,
            `• Edit existing ID/Name: \`${ctx.prefix}jarvis edit <old|#> <NEW_ID> [Character Name]\``,
            `• Switch by # or character: \`${ctx.prefix}jarvis voice zoya\` / \`${ctx.prefix}jarvis voice video\` / \`${ctx.prefix}jarvis voice 1\``,
            `• Delete saved ID: \`${ctx.prefix}jarvis voice del <ID|number>\``,
          ].join('\n');
          await ctx.reply(msg);
          return msg;
        }

        if (lowerTarget === 'clear' || lowerTarget === 'reset') {
          await vipStore.setRuntimeApiKeysAndPersist({ jarvisVoiceId: null });
          const summaryNow = getJarvisStatusSummary();
          const msg = `🎙️ Cleared dedicated JARVIS Auto-Reply Voice override.\n• Active JARVIS Voice ID: \`${summaryNow.jarvisVoiceId}\` (${summaryNow.jarvisVoiceIdSource})`;
          await ctx.reply(msg);
          return msg;
        }

        if (lowerTarget === 'del' || lowerTarget === 'delete' || lowerTarget === 'remove') {
          const delTarget = labelArgs.join(' ').trim();
          const saved = vipStore.listSavedVoiceIds();
          let targetId = delTarget;
          if (/^\d+$/.test(delTarget)) {
            const idx = Number(delTarget) - 1;
            targetId = saved[idx]?.id || '';
          }
          if (!targetId || !isValidElevenLabsVoiceId(targetId)) {
            const msg = `❌ Valid saved Voice ID ya number dein. Example: \`${ctx.prefix}jarvis voice del 2\``;
            await ctx.reply(msg);
            return msg;
          }
          const result = await vipStore.setRuntimeApiKeysAndPersist({ removeVoiceId: targetId });
          const msg = `🗑️ Removed Voice ID \`${targetId}\` from saved list.\n• Active Live Voice ID: \`${result.keys.elevenLabsVoiceId || getJarvisStatusSummary().voiceId}\``;
          await ctx.reply(msg);
          return msg;
        }

        // Resolve by saved numeric index (e.g. ".jarvis voice 2")
        let resolvedVoiceId = cleanTarget;
        let resolvedLabel = labelArgs.join(' ').trim();
        if (/^\d+$/.test(cleanTarget)) {
          const saved = vipStore.listSavedVoiceIds();
          const entry = saved[Number(cleanTarget) - 1];
          if (!entry) {
            const msg = `❌ Voice #${cleanTarget} nahi mila. \`${ctx.prefix}jarvis voices\` check karein.`;
            await ctx.reply(msg);
            return msg;
          }
          resolvedVoiceId = entry.id;
          resolvedLabel = resolvedLabel || entry.label;
        } else {
          const directPreset = FEMALE_VOICE_PRESETS.find(
            (p) =>
              p.id.toLowerCase() === lowerTarget ||
              p.characterName.toLowerCase() === lowerTarget ||
              p.characterName
                .toLowerCase()
                .split('/')
                .some((part) => part.trim() === lowerTarget)
          );
          if (directPreset) {
            resolvedVoiceId = directPreset.elevenLabsId;
            resolvedLabel = resolvedLabel || directPreset.label;
          } else if (!isValidElevenLabsVoiceId(cleanTarget)) {
            const resolved = resolveFemalePreset(cleanTarget);
            const isExplicitAlias = [
              'zoya',
              'gigi',
              'video',
              'cute',
              'playful',
              'anime',
              'bubbly',
              'mimi',
              'pakistani',
              'hira',
              'pk',
              'lily',
              'sarah',
              'natural',
              'default',
              'female',
              'alice',
              'matilda',
              'jessica',
            ].includes(lowerTarget);
            if (isExplicitAlias && !resolved.customElevenLabsId) {
              resolvedVoiceId = resolved.preset.elevenLabsId;
              resolvedLabel = resolvedLabel || resolved.preset.label;
            }
          }
        }

        if (!isValidElevenLabsVoiceId(resolvedVoiceId)) {
          const msg = `❌ Invalid ElevenLabs Voice ID \`${cleanTarget}\`.\nElevenLabs Voice IDs 10–60 alphanumeric characters ki hoti hain (e.g. \`hO2yZ8lxM3axUxL8OeKX\`).`;
          await ctx.reply(msg);
          return msg;
        }

        const savedRes = await vipStore.setRuntimeApiKeysAndPersist({
          addVoiceId: resolvedVoiceId,
          ...(resolvedLabel ? { addVoiceLabel: resolvedLabel } : {}),
          activateAddedVoice: true,
          voiceMode: 'jarvis',
        });
        const diagnostic = await verifyElevenLabsVoiceId(resolvedVoiceId).catch(() => null);
        const persistLabel = savedRes.persistence.persistedToMongo
          ? 'MongoDB + Live Memory'
          : 'Database + Live Memory';

        const diagLine = diagnostic
          ? diagnostic.status === 'ok'
            ? `• Verification: ✅ Live & Verified (${diagnostic.voiceName || resolvedVoiceId})`
            : diagnostic.status === 'missing_key'
              ? `• Verification: ⚠️ Saved live, lekin ELEVENLABS_API_KEY abhi set nahi hai`
              : `• Verification Notice: ⚠️ ${diagnostic.message}`
          : '';

        const msg = [
          `🎙️ *JARVIS Auto-Reply Voice Updated Live!*`,
          `• JARVIS Voice ID: \`${resolvedVoiceId}\``,
          `• Command Mode (.voicechg) Voice: \`${savedRes.keys.elevenLabsVoiceId || getJarvisStatusSummary().voiceId}\``,
          ...(resolvedLabel ? [`• Label: *${resolvedLabel}*`] : []),
          `• Saved To: *${persistLabel}* (No restart needed)`,
          ...(diagLine ? [diagLine] : []),
        ].join('\n');
        await ctx.reply(msg);
        return msg;
      };

      // Edit existing Voice ID live: ".jarvis edit <old|#> <new_id> [Name]"
      if (arg === 'edit' || arg === 'editvoice') {
        const oldTarget = (ctx.args[1] || '').trim().replace(/^['"]|['"]$/g, '');
        const newTarget = (ctx.args[2] || '').trim().replace(/^['"]|['"]$/g, '');
        const newLabel = ctx.args.slice(3).join(' ').trim();
        const saved = vipStore.listSavedVoiceIds();
        const resolvedOldId = /^\d+$/.test(oldTarget)
          ? saved[Number(oldTarget) - 1]?.id || ''
          : oldTarget;

        if (!resolvedOldId || !isValidElevenLabsVoiceId(newTarget)) {
          const msg = `Usage: \`${ctx.prefix}jarvis edit <old_ID|number> <NEW_VOICE_ID> [Name]\`\nExample: \`${ctx.prefix}jarvis edit 1 hO2yZ8lxM3axUxL8OeKX Urdu Female\``;
          await ctx.reply(msg);
          return msg;
        }

        const savedRes = await vipStore.setRuntimeApiKeysAndPersist({
          editVoiceOldId: resolvedOldId,
          editVoiceNewId: newTarget,
          ...(newLabel ? { editVoiceLabel: newLabel } : {}),
          activateEditedVoice: true,
          voiceMode: 'jarvis',
        });
        const diagnostic = await verifyElevenLabsVoiceId(newTarget).catch(() => null);
        const persistLabel = savedRes.persistence.persistedToMongo
          ? 'MongoDB + Live Memory'
          : 'Database + Live Memory';
        const diagLine = diagnostic
          ? diagnostic.status === 'ok'
            ? `• Verification: ✅ Live & Verified (${diagnostic.voiceName || newTarget})`
            : diagnostic.status === 'missing_key'
              ? `• Verification: ⚠️ Saved live, lekin ELEVENLABS_API_KEY abhi set nahi hai`
              : `• Verification Notice: ⚠️ ${diagnostic.message}`
          : '';
        const msg = [
          `✏️ *Voice ID Edited & Activated Live!*`,
          `• Old ID: \`${resolvedOldId}\``,
          `• New Active Voice ID: \`${newTarget}\``,
          ...(newLabel ? [`• Label: *${newLabel}*`] : []),
          `• Saved To: *${persistLabel}* (No restart needed)`,
          ...(diagLine ? [diagLine] : []),
        ].join('\n');
        await ctx.reply(msg);
        return msg;
      }

      // Voice ID add/change/list inside .jarvis
      if (
        arg === 'setvoice' ||
        arg === 'addvoice' ||
        arg === 'voiceid' ||
        arg === 'changevoice' ||
        arg === 'voices' ||
        arg === 'add' ||
        arg === 'change'
      ) {
        if (arg === 'voices') {
          return applyVoiceIdLive('list', []);
        }
        return applyVoiceIdLive(rawArg1 || 'list', ctx.args.slice(2));
      }

      if (arg === 'voice' && rawArg1) {
        return applyVoiceIdLive(rawArg1, ctx.args.slice(2));
      }

      // If user directly pasted a 15-60 char ElevenLabs Voice ID after .jarvis (e.g. ".jarvis hO2yZ8lxM3axUxL8OeKX")
      if (
        rawArg0 &&
        !/^(on|off|text|text_only|voice|voice_only|both|mode|status|help|voices|edit|editvoice)$/i.test(rawArg0) &&
        /^[A-Za-z0-9_-]{15,60}$/.test(rawArg0)
      ) {
        return applyVoiceIdLive(rawArg0, ctx.args.slice(1));
      }

      await vipStore.refreshRuntimeApiKeysLive();
      const summary = getJarvisStatusSummary();

      const requestedMode =
        arg === 'text' || arg === 'text_only'
          ? 'text_only'
          : arg === 'voice' || arg === 'voice_only'
            ? 'voice_only'
            : arg === 'both'
              ? 'both'
              : arg === 'mode'
                ? arg1 === 'text' || arg1 === 'text_only'
                  ? 'text_only'
                  : arg1 === 'voice' || arg1 === 'voice_only'
                    ? 'voice_only'
                    : arg1 === 'both'
                      ? 'both'
                      : null
                : null;

      if (requestedMode) {
        const { config: updated } = await saveConfigAndPersist({ jarvisOutputMode: requestedMode });
        logger.info('assistant', `Fadi King Digital Assistant Output Mode set to ${requestedMode} by +${ctx.senderNumber || 'owner'}`);
        const msg = `🎙️ *Fadi King Assistant Output Mode Updated*\n• Output Mode: *${formatModeLabel(updated.jarvisOutputMode)}* (persisted in database)`;
        await ctx.reply(msg);
        return msg;
      }

      if (arg === 'on' || arg === 'off') {
        const enabled = arg === 'on';
        const diagWarn =
          summary.voiceDiagnostic.fallbackTriggered &&
          summary.voiceDiagnostic.status !== 'ok' &&
          summary.voiceDiagnostic.status !== 'untested'
            ? [`• ⚠️ Voice Warning: ${summary.voiceDiagnostic.message}`]
            : [];
        if (ctx.isGroup) {
          vipStore.updateGroupConfig(ctx.chatId, { aiEnabled: enabled });
          logger.info('assistant', `Fadi King Group Assistant turned ${enabled ? 'ON' : 'OFF'} for ${ctx.chatId}`);
          const msg = enabled
            ? [
                `🎙️ *Fadi King Digital Assistant turned ON (This Group Only)*`,
                `• Scope: Strictly active in this group only (other groups & IB stay unaffected)`,
                `• Language: Polite Pakistani Urdu + Custom DP/Logo/Image generation`,
                `• Output Mode: *${formatModeLabel(cfg.jarvisOutputMode)}*`,
                `• Engine: ${summary.groqReady ? 'Ready' : '⚠️ Missing GROQ_API_KEY'}`,
                `• Female Voice: ${summary.elevenLabsReady ? `ElevenLabs Ready (\`${summary.voiceId}\`)` : '⚠️ Missing ELEVENLABS_API_KEY'}`,
                ...diagWarn,
              ].join('\n')
            : `🎙️ *Fadi King Digital Assistant turned OFF*\nAutomatic replies are now paused for this group.`;
          await ctx.reply(msg);
          return msg;
        }

        const { config: updated } = await saveConfigAndPersist({
          ibAssistantEnabled: enabled,
          aiEnabled: enabled,
          jarvisEnabled: false,
        });
        logger.info('assistant', `Fadi King IB Assistant turned ${enabled ? 'ON' : 'OFF'} by +${ctx.senderNumber || 'owner'}`);
        const msg = enabled
          ? [
              `🎙️ *Fadi King Digital Assistant turned ON (IB Only)*`,
              `• Scope: Responds to all users in Private IB only (groups remain separate)`,
              `• Language: Polite Pakistani Urdu + Custom DP/Logo/Image generation`,
              `• Output Mode: *${formatModeLabel(updated.jarvisOutputMode)}*`,
              `• Engine: ${summary.groqReady ? 'Ready' : '⚠️ Missing GROQ_API_KEY'}`,
              `• Female Voice: ${summary.elevenLabsReady ? `ElevenLabs Ready (\`${summary.voiceId}\`)` : '⚠️ Missing ELEVENLABS_API_KEY'}`,
              ...diagWarn,
            ].join('\n')
          : `🎙️ *Fadi King Digital Assistant turned OFF (IB)*\nPrivate IB auto-replies and voice notes are now paused.`;
        await ctx.reply(msg);
        return msg;
      }

      const groupCfg = ctx.isGroup ? vipStore.getGroupConfig(ctx.chatId) : null;
      const scopeStatus = ctx.isGroup ? Boolean(groupCfg?.aiEnabled) : Boolean(cfg.ibAssistantEnabled);
      const savedVoices = vipStore.listSavedVoiceIds();
      const msg = [
        `🎙️ *Fadi King Digital Assistant (Pakistani Urdu)*`,
        `• ${ctx.isGroup ? 'This Group Status' : 'Private IB Status'}: *${scopeStatus ? 'ON' : 'OFF'}*`,
        `• Output Mode: *${formatModeLabel(cfg.jarvisOutputMode)}*`,
        `• Scope Control: Replies ONLY in activated IB or specifically activated groups`,
        `• Groq Key: ${summary.groqReady ? `✅ Configured (\`${summary.groqPreview}\`)` : '❌ Not Set'}`,
        `• ElevenLabs Key: ${summary.elevenLabsReady ? `✅ Configured (\`${summary.elevenLabsPreview}\`)` : '❌ Not Set'}`,
        `• Command Mode (.voicechg) Voice: \`${summary.voiceId}\``,
        `• JARVIS Auto-Reply Voice: \`${summary.jarvisVoiceId}\` (${savedVoices.length} saved)`,
        ...(summary.voiceDiagnostic.status !== 'untested'
          ? [
              `• Voice Status: ${
                summary.voiceDiagnostic.status === 'ok'
                  ? `✅ Active (${summary.voiceDiagnostic.actualVoiceId})`
                  : `⚠️ ${summary.voiceDiagnostic.message}`
              }`,
            ]
          : []),
        '',
        `Usage:`,
        `• \`${ctx.prefix}jarvis on\` / \`off\` — Activate or deactivate in current ${ctx.isGroup ? 'group' : 'IB'}`,
        `• \`${ctx.prefix}jarvis voice <VOICE_ID> [Name]\` — Add or switch Voice ID live`,
        `• \`${ctx.prefix}jarvis voices\` — List saved Voice IDs & presets`,
        `• \`${ctx.prefix}jarvis text\` / \`voice\` / \`both\` — Set strict output mode`,
      ].join('\n');
      await ctx.reply(msg);
      return msg;
    },
  },
];
