import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  Bot,
  Check,
  CheckCircle2,
  ClipboardPaste,
  Copy,
  Database,
  Eye,
  EyeOff,
  KeyRound,
  MessageSquareText,
  Mic,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldCheck,
  Sparkles,
  Trash2,
  Users,
  Volume2,
  X,
} from 'lucide-react';
import type {
  AdminAiSettingsView,
  BotConfigView,
  FullVoicePipelineDiagnosticView,
  GroupConfig,
  JarvisOutputMode,
  KeyConfigSource,
} from '../types/bot';

interface BotAiSettingsSectionProps {
  adminToken: string;
  config: BotConfigView | null;
  liveAiSettings?: AdminAiSettingsView;
  groups?: GroupConfig[];
  onRefresh: () => Promise<void>;
  onConfigSynced?: (cfg: Partial<BotConfigView>) => void;
}

const OUTPUT_MODE_OPTIONS: Array<{
  mode: JarvisOutputMode;
  title: string;
  subtitle: string;
  badge: string;
}> = [
  {
    mode: 'text_only',
    title: 'Enable Text Output Only',
    subtitle:
      'Replies with short, friendly casual Pakistani Urdu text. Voice synthesis is skipped.',
    badge: 'TEXT ONLY',
  },
  {
    mode: 'voice_only',
    title: 'Enable Voice Output Only',
    subtitle:
      'Sends short, natural female Pakistani Urdu WhatsApp voice notes (PTT) only. Text replies are blocked.',
    badge: 'VOICE ONLY',
  },
  {
    mode: 'both',
    title: 'Enable Both Text & Voice',
    subtitle:
      'Sends short, friendly Pakistani Urdu text replies together with a concise female WhatsApp voice note.',
    badge: 'TEXT + VOICE',
  },
];

function formatSourceLabel(source: KeyConfigSource): string {
  switch (source) {
    case 'database':
      return 'Admin DB Override (Persisted)';
    case 'env':
      return 'Server Environment (.env / Railway)';
    case 'default':
      return 'Built-in Default';
    default:
      return 'Not Configured';
  }
}

export function BotAiSettingsSection({
  adminToken,
  config,
  liveAiSettings,
  groups = [],
  onRefresh,
  onConfigSynced,
}: BotAiSettingsSectionProps) {
  const [settings, setSettings] = useState<AdminAiSettingsView | null>(
    () => liveAiSettings || null
  );
  const [loading, setLoading] = useState(!liveAiSettings);
  const [saving, setSaving] = useState(false);
  const [switchingVoiceId, setSwitchingVoiceId] = useState<string | null>(null);
  const [testingVoice, setTestingVoice] = useState(false);
  const [togglingMode, setTogglingMode] = useState<JarvisOutputMode | null>(null);
  const [togglingIb, setTogglingIb] = useState(false);
  const [togglingGroupId, setTogglingGroupId] = useState<string | null>(null);
  const [newGroupJid, setNewGroupJid] = useState('');

  const [groqApiKey, setGroqApiKey] = useState('');
  const [elevenLabsApiKey, setElevenLabsApiKey] = useState('');
  const [elevenLabsVoiceId, setElevenLabsVoiceId] = useState(
    () => liveAiSettings?.elevenLabsVoiceId || ''
  );
  const [newVoiceIdInput, setNewVoiceIdInput] = useState('');
  const [newVoiceLabelInput, setNewVoiceLabelInput] = useState('');
  const [editingVoiceOriginalId, setEditingVoiceOriginalId] = useState<string | null>(null);
  const [editingVoiceIdValue, setEditingVoiceIdValue] = useState('');
  const [editingVoiceLabelValue, setEditingVoiceLabelValue] = useState('');
  const [showGroq, setShowGroq] = useState(false);
  const [showElevenLabs, setShowElevenLabs] = useState(false);
  const voiceInputDirtyRef = useRef(false);
  const isMutatingRef = useRef(false);
  const copiedBufferRef = useRef<string>(
    typeof window !== 'undefined' ? sessionStorage.getItem('fkmd_admin_clipboard') || '' : ''
  );
  const [clipboardBadge, setClipboardBadge] = useState<{
    field: string;
    label: 'Copied!' | 'Pasted!';
  } | null>(null);
  const clipboardTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [pipelineDiagnostic, setPipelineDiagnostic] =
    useState<FullVoicePipelineDiagnosticView | null>(null);

  function showClipboardBadge(field: string, label: 'Copied!' | 'Pasted!') {
    if (clipboardTimerRef.current) {
      clearTimeout(clipboardTimerRef.current);
    }
    setClipboardBadge({ field, label });
    clipboardTimerRef.current = setTimeout(() => {
      setClipboardBadge(null);
    }, 1800);
  }

  useEffect(() => {
    return () => {
      if (clipboardTimerRef.current) {
        clearTimeout(clipboardTimerRef.current);
      }
    };
  }, []);

  async function writeTextToClipboard(field: string, rawValue: string) {
    const clean = rawValue.trim();
    if (!clean) {
      setFeedback({ type: 'err', text: 'Nothing to copy — field is currently empty.' });
      return;
    }
    copiedBufferRef.current = clean;
    try {
      sessionStorage.setItem('fkmd_admin_clipboard', clean);
    } catch {
      // Ignore storage access restriction
    }
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(clean);
      }
    } catch {
      // Fallback internal buffer already populated for iframe environments
    }
    showClipboardBadge(field, 'Copied!');
  }

  async function handleCopyConfiguredKey(
    field: string,
    keyType: 'groq' | 'elevenlabs',
    currentInputValue: string
  ) {
    if (currentInputValue.trim()) {
      await writeTextToClipboard(field, currentInputValue);
      return;
    }
    try {
      const res = await fetch('/api/admin/ai-settings/copy-key', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ keyType }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok || !data.value) {
        setFeedback({
          type: 'err',
          text: data.error || `No active ${keyType.toUpperCase()} key stored yet.`,
        });
        return;
      }
      await writeTextToClipboard(field, String(data.value));
    } catch {
      setFeedback({ type: 'err', text: 'Could not retrieve active key for copying.' });
    }
  }

  async function handlePasteIntoField(field: string, applyValue: (value: string) => void) {
    let text = '';
    try {
      if (navigator.clipboard?.readText) {
        text = (await navigator.clipboard.readText()) || '';
      }
    } catch {
      // Clipboard read can be blocked in embedded iframes; fall back to internal copied buffer
    }
    if (!text.trim()) {
      text = copiedBufferRef.current;
      if (!text) {
        try {
          text = sessionStorage.getItem('fkmd_admin_clipboard') || '';
        } catch {
          text = '';
        }
      }
    }
    const clean = text.trim();
    if (!clean) {
      setFeedback({
        type: 'err',
        text: 'Clipboard is empty — click Copy on a key or Voice ID first.',
      });
      return;
    }
    copiedBufferRef.current = clean;
    applyValue(clean);
    showClipboardBadge(field, 'Pasted!');
  }

  const loadSettings = useCallback(async () => {
    try {
      const res = await fetch('/api/admin/ai-settings', {
        headers: { Authorization: `Bearer ${adminToken}` },
        cache: 'no-store',
      });
      if (!res.ok) return;
      const data = await res.json();
      if (data.ok && data.aiSettings && !isMutatingRef.current) {
        const next: AdminAiSettingsView = data.aiSettings;
        setSettings(next);
        if (!voiceInputDirtyRef.current) {
          setElevenLabsVoiceId(next.elevenLabsVoiceId || '');
        }
      }
    } catch {
      // Ignore transient polling error
    } finally {
      setLoading(false);
    }
  }, [adminToken]);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  // Real-time sync when status polls update (ignore stale polls while a switch/save is in flight)
  useEffect(() => {
    if (!liveAiSettings || isMutatingRef.current) return;
    setSettings(liveAiSettings);
    if (!voiceInputDirtyRef.current) {
      setElevenLabsVoiceId(liveAiSettings.elevenLabsVoiceId || '');
    }
    setLoading(false);
  }, [liveAiSettings]);

  // Keep enabled flags aligned if updated via WhatsApp commands (.ai on/off)
  useEffect(() => {
    if (!config || isMutatingRef.current) return;
    setSettings((prev) => {
      if (!prev) return prev;
      const nextMode = config.jarvisOutputMode ?? prev.jarvisOutputMode;
      const nextIb = config.ibAssistantEnabled ?? prev.ibAssistantEnabled;
      const nextAi = config.aiEnabled ?? prev.aiEnabled;
      if (
        nextMode === prev.jarvisOutputMode &&
        nextIb === prev.ibAssistantEnabled &&
        nextAi === prev.aiEnabled
      ) {
        return prev;
      }
      return {
        ...prev,
        jarvisOutputMode: nextMode,
        ibAssistantEnabled: nextIb,
        aiEnabled: nextAi,
      };
    });
  }, [config]);

  async function applySettingsPayload(
    payload: Record<string, unknown>,
    successMessage: string
  ): Promise<boolean> {
    setFeedback(null);
    isMutatingRef.current = true;
    try {
      const res = await fetch('/api/admin/ai-settings', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        setFeedback({
          type: 'err',
          text: data.error || 'Failed to save assistant configuration.',
        });
        return false;
      }

      if (data.aiSettings) {
        const next: AdminAiSettingsView = data.aiSettings;
        setSettings(next);
        setElevenLabsVoiceId(next.elevenLabsVoiceId || '');
      }
      if (data.config && onConfigSynced) {
        onConfigSynced(data.config);
      }

      const persistenceNote = data.mongoPersisted
        ? ' Saved permanently to MongoDB.'
        : data.mongoConfigured === false
          ? ' Saved to local SQLite (configure MONGODB_URI for cloud persistence across redeploys).'
          : '';
      const railwayNote = data.railwaySynced ? ' Synced with Railway variables.' : '';
      setFeedback({
        type: 'ok',
        text: `${successMessage}${persistenceNote}${railwayNote}`,
      });
      await onRefresh();
      return true;
    } catch {
      setFeedback({
        type: 'err',
        text: 'Network error while saving assistant configuration.',
      });
      return false;
    } finally {
      isMutatingRef.current = false;
    }
  }

  async function handleSaveAndApply(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    try {
      const payload: Record<string, unknown> = {
        jarvisOutputMode: settings?.jarvisOutputMode || config?.jarvisOutputMode || 'both',
        ibAssistantEnabled:
          settings?.ibAssistantEnabled ?? Boolean(config?.ibAssistantEnabled),
      };

      if (groqApiKey.trim()) {
        payload.groqApiKey = groqApiKey.trim();
      }
      if (elevenLabsApiKey.trim()) {
        payload.elevenLabsApiKey = elevenLabsApiKey.trim();
      }
      if (elevenLabsVoiceId.trim()) {
        payload.elevenLabsVoiceId = elevenLabsVoiceId.trim();
      }

      const ok = await applySettingsPayload(
        payload,
        'API keys, Voice ID & Fadi King Digital Assistant settings saved and applied immediately.'
      );
      if (ok) {
        voiceInputDirtyRef.current = false;
        setGroqApiKey('');
        setElevenLabsApiKey('');
      }
    } finally {
      setSaving(false);
    }
  }

  async function handleApplyVoiceIdLive(voiceIdToApply: string, customLabel?: string) {
    const cleanId = voiceIdToApply.trim();
    if (!cleanId) {
      setFeedback({ type: 'err', text: 'Enter a valid ElevenLabs Voice ID first.' });
      return;
    }
    voiceInputDirtyRef.current = false;
    setElevenLabsVoiceId(cleanId);
    setSwitchingVoiceId(cleanId);
    try {
      const ok = await applySettingsPayload(
        {
          elevenLabsVoiceId: cleanId,
          ...(customLabel?.trim() ? { voiceLabel: customLabel.trim() } : {}),
        },
        `ElevenLabs Voice switched live to ${customLabel?.trim() ? `${customLabel.trim()} (${cleanId})` : cleanId}.`
      );
      if (ok) {
        voiceInputDirtyRef.current = false;
        setElevenLabsVoiceId(cleanId);
      }
    } finally {
      setSwitchingVoiceId(null);
    }
  }

  async function handleAddNewVoiceId(activateNow: boolean) {
    const cleanId = newVoiceIdInput.trim();
    if (!cleanId) {
      setFeedback({ type: 'err', text: 'Paste a new ElevenLabs Voice ID to add.' });
      return;
    }
    setSwitchingVoiceId(cleanId);
    try {
      const cleanLabel = newVoiceLabelInput.trim();
      const ok = await applySettingsPayload(
        {
          addVoiceId: cleanId,
          ...(cleanLabel ? { addVoiceLabel: cleanLabel } : {}),
          activateAddedVoice: activateNow,
        },
        activateNow
          ? `Added & switched live to Voice ID ${cleanId}${cleanLabel ? ` (${cleanLabel})` : ''}.`
          : `Saved Voice ID ${cleanId}${cleanLabel ? ` (${cleanLabel})` : ''} to your Voice Library.`
      );
      if (ok) {
        if (activateNow) {
          voiceInputDirtyRef.current = false;
          setElevenLabsVoiceId(cleanId);
        }
        setNewVoiceIdInput('');
        setNewVoiceLabelInput('');
      }
    } finally {
      setSwitchingVoiceId(null);
    }
  }

  async function handleRemoveSavedVoiceId(voiceIdToRemove: string) {
    setSwitchingVoiceId(voiceIdToRemove);
    try {
      await applySettingsPayload(
        { removeVoiceId: voiceIdToRemove },
        `Removed Voice ID ${voiceIdToRemove} from saved list.`
      );
    } finally {
      setSwitchingVoiceId(null);
    }
  }

  function startEditingVoiceId(entry: { id: string; label: string }) {
    setEditingVoiceOriginalId(entry.id);
    setEditingVoiceIdValue(entry.id);
    setEditingVoiceLabelValue(entry.label);
  }

  function cancelEditingVoiceId() {
    setEditingVoiceOriginalId(null);
    setEditingVoiceIdValue('');
    setEditingVoiceLabelValue('');
  }

  async function handleSaveEditedVoiceId(activateNow = true) {
    if (!editingVoiceOriginalId) return;
    const cleanNewId = editingVoiceIdValue.trim();
    const cleanLabel = editingVoiceLabelValue.trim();
    if (!cleanNewId) {
      setFeedback({ type: 'err', text: 'Enter a valid ElevenLabs Voice ID.' });
      return;
    }
    setSwitchingVoiceId(editingVoiceOriginalId);
    try {
      const ok = await applySettingsPayload(
        {
          editVoiceOldId: editingVoiceOriginalId,
          editVoiceNewId: cleanNewId,
          ...(cleanLabel ? { editVoiceLabel: cleanLabel } : {}),
          activateEditedVoice: activateNow,
        },
        activateNow
          ? `Edited Voice ID to ${cleanNewId} and activated live.`
          : `Updated saved Voice ID ${cleanNewId}.`
      );
      if (ok) {
        if (activateNow) {
          voiceInputDirtyRef.current = false;
          setElevenLabsVoiceId(cleanNewId);
        }
        cancelEditingVoiceId();
      }
    } finally {
      setSwitchingVoiceId(null);
    }
  }

  async function handleTestVoiceId(targetId?: string) {
    setTestingVoice(true);
    setFeedback(null);
    try {
      const res = await fetch('/api/admin/ai-settings/test-voice', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({
          elevenLabsVoiceId: targetId || elevenLabsVoiceId.trim() || settings?.elevenLabsVoiceId,
        }),
      });
      const data = await res.json();
      if (data.aiSettings) {
        setSettings(data.aiSettings);
      }
      if (data.pipeline) {
        setPipelineDiagnostic(data.pipeline as FullVoicePipelineDiagnosticView);
      }
      if (data.pipeline?.ok || data.diagnostic?.status === 'ok') {
        setFeedback({ type: 'ok', text: data.diagnostic?.message || 'Full voice pipeline passed.' });
      } else {
        setFeedback({
          type: 'err',
          text:
            data.diagnostic?.message ||
            data.pipeline?.groq?.error ||
            data.pipeline?.whatsappFormat?.error ||
            data.error ||
            'Voice ID check failed.',
        });
      }
    } catch {
      setFeedback({ type: 'err', text: 'Network error while verifying ElevenLabs Voice ID.' });
    } finally {
      setTestingVoice(false);
    }
  }

  async function handleClearOverride(
    field: 'clearGroqApiKey' | 'clearElevenLabsApiKey' | 'clearElevenLabsVoiceId',
    label: string
  ) {
    setSaving(true);
    try {
      const ok = await applySettingsPayload(
        { [field]: true },
        `Cleared saved Admin DB override for ${label}.`
      );
      if (ok && field === 'clearElevenLabsVoiceId') {
        voiceInputDirtyRef.current = false;
      }
    } finally {
      setSaving(false);
    }
  }

  async function handleSelectOutputMode(mode: JarvisOutputMode) {
    setTogglingMode(mode);
    try {
      const modeTitle =
        OUTPUT_MODE_OPTIONS.find((item) => item.mode === mode)?.title || mode;
      await applySettingsPayload(
        { jarvisOutputMode: mode },
        `Output mode switched to "${modeTitle}" and saved persistently.`
      );
    } finally {
      setTogglingMode(null);
    }
  }

  async function handleToggleIbScope(nextValue: boolean) {
    setTogglingIb(true);
    try {
      await applySettingsPayload(
        { ibAssistantEnabled: nextValue },
        `Private IB Assistant turned ${nextValue ? 'ON (responds to all users in IB)' : 'OFF (silently drops IB chats)'}.`
      );
    } finally {
      setTogglingIb(false);
    }
  }

  async function handleToggleGroupActivation(groupId: string, nextValue: boolean) {
    const cleanId = groupId.trim();
    if (!cleanId) return;
    setTogglingGroupId(cleanId);
    setFeedback(null);
    try {
      const res = await fetch(`/api/groups/${encodeURIComponent(cleanId)}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ aiEnabled: nextValue }),
      });
      if (!res.ok) {
        setFeedback({ type: 'err', text: `Failed to update group ${cleanId}.` });
        return;
      }
      setFeedback({
        type: 'ok',
        text: `Group ${cleanId} assistant turned ${nextValue ? 'ON' : 'OFF'} (other groups remain untouched).`,
      });
      await Promise.all([loadSettings(), onRefresh()]);
    } catch {
      setFeedback({ type: 'err', text: 'Network error while updating group activation.' });
    } finally {
      setTogglingGroupId(null);
    }
  }

  async function handleActivateCustomGroup() {
    const raw = newGroupJid.trim();
    if (!raw) return;
    const normalized = raw.includes('@') ? raw : `${raw}@g.us`;
    await handleToggleGroupActivation(normalized, true);
    setNewGroupJid('');
  }

  const activeMode: JarvisOutputMode =
    settings?.jarvisOutputMode || config?.jarvisOutputMode || 'both';
  const ibActive = settings?.ibAssistantEnabled ?? Boolean(config?.ibAssistantEnabled);

  const mergedGroupActivations = (() => {
    const map = new Map<string, boolean>();
    for (const g of groups) {
      map.set(g.groupId, Boolean(g.aiEnabled));
    }
    for (const g of settings?.groupActivations || []) {
      map.set(g.groupId, Boolean(g.aiEnabled));
    }
    return Array.from(map.entries()).map(([groupId, aiEnabled]) => ({
      groupId,
      aiEnabled,
    }));
  })();

  return (
    <section className="glass-surface rounded-2xl p-6 space-y-6">
      {/* Header + Persistent Storage Status */}
      <div className="flex flex-wrap items-start justify-between gap-4 pb-5 border-b border-white/[0.07]">
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-xl bg-[#8B5CF6]/15 border border-[#8B5CF6]/35 flex items-center justify-center shrink-0">
            <Sparkles className="w-5 h-5 text-[#C4B5FD]" />
          </div>
          <div>
            <h2 className="text-lg font-semibold text-white">
              Fadi King Digital Assistant &amp; AI Settings
            </h2>
            <p className="text-xs text-[#9E97C2] mt-0.5 max-w-2xl">
              Manage <span className="font-mono text-[#D5D0ED]">GROQ_API_KEY</span>,{' '}
              <span className="font-mono text-[#D5D0ED]">ELEVENLABS_API_KEY</span>,{' '}
              <span className="font-mono text-[#D5D0ED]">ELEVENLABS_VOICE_ID</span>, strict
              text/voice output modes, and chat/group activation scope directly from the Admin
              Panel.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono">
          <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/[0.05] border border-white/[0.09] text-[#D5D0ED]">
            <Database className="w-3.5 h-3.5 text-[#A78BFA]" />
            <span>
              Storage: {settings?.mongoReady ? 'MongoDB + SQLite' : settings?.dbEngine || 'sqlite'}
              {settings?.persistentVolumeMounted ? ' · Persistent Vol' : ''}
            </span>
          </span>
          <button
            type="button"
            onClick={() => void loadSettings()}
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/[0.05] hover:bg-white/[0.1] border border-white/[0.09] text-[#C4BFE0] hover:text-white transition-colors cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {/* Identity, Language & Audio-to-Audio Behavior Summary */}
      <div className="rounded-xl bg-[#0A0714]/85 border border-emerald-500/25 p-4 flex flex-wrap items-start justify-between gap-4">
        <div className="flex items-start gap-3">
          <ShieldCheck className="w-5 h-5 text-emerald-400 shrink-0 mt-0.5" />
          <div className="space-y-1">
            <div className="text-xs font-semibold text-white">
              Official Fadi King Persona · Audio-to-Audio Voice Notes · Ultra-Short Casual Urdu
            </div>
            <p className="text-[11px] text-[#B8B2D8] leading-relaxed max-w-3xl">
              Listens to incoming WhatsApp voice notes, replies naturally in the same language as a
              PTT female voice note using your configured Voice ID, keeps text chats brief in
              Pakistani Urdu without repetitive ads, and generates DPs/logos on request.
            </p>
          </div>
        </div>
        <span className="text-[10px] font-mono px-2.5 py-1 rounded-md bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 shrink-0">
          MONGODB-FIRST KEYS
        </span>
      </div>

      {/* Output Mode Controls (Strict Mutually-Exclusive Toggles) */}
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-white">Output Mode Controls</h3>
            <p className="text-xs text-[#9E97C2]">
              Strictly enforced in message handling to prevent double-processing or unwanted text fallbacks.
            </p>
          </div>
          <span className="text-[11px] font-mono px-2.5 py-1 rounded-lg bg-[#8B5CF6]/15 border border-[#8B5CF6]/35 text-[#DDD6FE]">
            Active Mode: {OUTPUT_MODE_OPTIONS.find((m) => m.mode === activeMode)?.badge || 'TEXT + VOICE'}
          </span>
        </div>

        <div
          role="radiogroup"
          aria-label="Assistant Output Mode"
          className="grid grid-cols-1 md:grid-cols-3 gap-3"
        >
          {OUTPUT_MODE_OPTIONS.map((opt) => {
            const isSelected = activeMode === opt.mode;
            const isBusy = togglingMode === opt.mode;
            const Icon =
              opt.mode === 'text_only'
                ? MessageSquareText
                : opt.mode === 'voice_only'
                  ? Mic
                  : Volume2;

            return (
              <button
                key={opt.mode}
                type="button"
                role="radio"
                aria-checked={isSelected}
                aria-pressed={isSelected}
                disabled={Boolean(togglingMode) || saving}
                onClick={() => void handleSelectOutputMode(opt.mode)}
                className={`text-left rounded-xl p-4 border transition-all cursor-pointer disabled:opacity-60 ${
                  isSelected
                    ? 'bg-gradient-to-br from-[#8B5CF6]/25 to-[#7C3AED]/15 border-[#A78BFA]/70 shadow-[0_0_24px_-8px_rgba(139,92,246,0.55)]'
                    : 'bg-[#0A0714]/85 border-white/[0.08] hover:border-white/[0.2] hover:bg-white/[0.04]'
                }`}
              >
                <div className="flex items-center justify-between gap-2 mb-2">
                  <div className="flex items-center gap-2">
                    <div
                      className={`w-8 h-8 rounded-lg flex items-center justify-center ${
                        isSelected
                          ? 'bg-[#8B5CF6] text-white'
                          : 'bg-white/[0.06] text-[#9E97C2]'
                      }`}
                    >
                      <Icon className="w-4 h-4" />
                    </div>
                    <span className="text-[11px] font-mono font-semibold tracking-wide text-[#C4B5FD]">
                      {opt.badge}
                    </span>
                  </div>
                  <span
                    className={`px-2 py-0.5 rounded-md text-[10px] font-mono font-semibold ${
                      isSelected
                        ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/35'
                        : 'bg-white/[0.05] text-[#8B84AD]'
                    }`}
                  >
                    {isBusy ? 'SAVING...' : isSelected ? 'ACTIVE' : 'OFF'}
                  </span>
                </div>
                <div className="text-sm font-semibold text-white">{opt.title}</div>
                <p className="text-xs text-[#9E97C2] mt-1 leading-relaxed">{opt.subtitle}</p>
              </button>
            );
          })}
        </div>

        {/* Strict Chat Activation & Scope Control */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 pt-2">
          {/* Private IB Scope Toggle */}
          <div className="rounded-xl bg-[#0A0714]/80 border border-white/[0.08] p-4 flex flex-col justify-between gap-3">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-2.5 min-w-0">
                <Bot className="w-4 h-4 text-[#A78BFA] shrink-0 mt-0.5" />
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-white">
                    Private IB Activation (All Direct Messages)
                  </div>
                  <p className="text-[11px] text-[#9E97C2] mt-0.5 leading-relaxed">
                    When turned ON, responds to all users in Private IB. When OFF, all IB chats are
                    silently ignored. Unactivated groups never reply regardless of IB state.
                  </p>
                </div>
              </div>
              <button
                type="button"
                aria-pressed={ibActive}
                disabled={togglingIb || saving}
                onClick={() => void handleToggleIbScope(!ibActive)}
                className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 ${
                  ibActive
                    ? 'bg-emerald-600 hover:bg-emerald-500 text-white'
                    : 'bg-white/[0.07] hover:bg-white/[0.12] text-[#C4BFE0]'
                }`}
              >
                {togglingIb ? 'Updating...' : ibActive ? 'IB Active (ON)' : 'IB Silent (OFF)'}
              </button>
            </div>
            <div className="text-[11px] text-[#8B84AD] font-mono">
              WhatsApp Owner Toggle: .ai on / .ai off inside IB
            </div>
          </div>

          {/* Group-by-Group Activation Controls */}
          <div className="rounded-xl bg-[#0A0714]/80 border border-white/[0.08] p-4 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Users className="w-4 h-4 text-[#A78BFA] shrink-0" />
                <span className="text-xs font-semibold text-white">
                  Group-by-Group Activation (Strict Scope)
                </span>
              </div>
              <span className="text-[10px] font-mono text-[#9E97C2]">
                {mergedGroupActivations.filter((g) => g.aiEnabled).length} Active
              </span>
            </div>

            <div className="flex items-center gap-2">
              <input
                type="text"
                value={newGroupJid}
                onChange={(e) => setNewGroupJid(e.target.value)}
                placeholder="Activate Group JID (e.g. 120363...@g.us)"
                className="flex-1 min-w-0 px-3 py-1.5 rounded-lg bg-[#06040E] border border-white/[0.1] text-xs font-mono text-white placeholder:text-[#5F5882] focus:outline-none focus:border-[#8B5CF6]"
              />
              <button
                type="button"
                disabled={!newGroupJid.trim() || Boolean(togglingGroupId)}
                onClick={() => void handleActivateCustomGroup()}
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-[#8B5CF6] hover:bg-[#7C3AED] text-xs font-semibold text-white whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Activate</span>
              </button>
            </div>

            {mergedGroupActivations.length === 0 ? (
              <p className="text-[11px] text-[#8B84AD]">
                No groups registered yet. Send <span className="font-mono text-[#D5D0ED]">.ai on</span>{' '}
                inside a specific WhatsApp group or paste its JID above.
              </p>
            ) : (
              <div className="max-h-32 overflow-y-auto space-y-1.5 pr-1">
                {mergedGroupActivations.map((g) => (
                  <div
                    key={g.groupId}
                    className="flex items-center justify-between gap-2 rounded-lg bg-[#06040E]/90 border border-white/[0.06] px-2.5 py-1.5"
                  >
                    <span className="text-[11px] font-mono text-[#D5D0ED] truncate">
                      {g.groupId}
                    </span>
                    <button
                      type="button"
                      disabled={togglingGroupId === g.groupId}
                      onClick={() => void handleToggleGroupActivation(g.groupId, !g.aiEnabled)}
                      className={`px-2.5 py-1 rounded-md text-[10px] font-semibold whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 ${
                        g.aiEnabled
                          ? 'bg-emerald-600/80 hover:bg-emerald-500 text-white'
                          : 'bg-white/[0.07] hover:bg-white/[0.12] text-[#9E97C2]'
                      }`}
                    >
                      {togglingGroupId === g.groupId
                        ? '...'
                        : g.aiEnabled
                          ? 'Active (ON)'
                          : 'Ignored (OFF)'}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* API Key & Voice ID Management Form */}
      <form
        onSubmit={handleSaveAndApply}
        className="space-y-4 pt-4 border-t border-white/[0.07]"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <KeyRound className="w-4 h-4 text-[#A78BFA]" />
            <h3 className="text-sm font-semibold text-white">
              API Key &amp; Voice ID Management
            </h3>
          </div>
          <span className="text-[11px] text-[#9E97C2]">
            Leave a secret key field blank to keep its existing stored value.
          </span>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
          {/* GROQ_API_KEY */}
          <div className="rounded-xl bg-[#0A0714]/80 border border-white/[0.08] p-4 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor="admin-groq-api-key"
                className="text-xs font-mono font-semibold text-[#DDD6FE]"
              >
                GROQ_API_KEY
              </label>
              <span
                className={`text-[10px] font-mono px-2 py-0.5 rounded-md ${
                  settings?.groqConfigured
                    ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                    : 'bg-rose-500/15 text-rose-300 border border-rose-500/30'
                }`}
              >
                {settings?.groqConfigured
                  ? `ACTIVE (${settings.groqPreview || 'configured'})`
                  : 'MISSING'}
              </span>
            </div>

            <div className="flex items-center justify-end gap-1.5">
              <button
                type="button"
                onClick={() => void handleCopyConfiguredKey('groq-key', 'groq', groqApiKey)}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white/[0.06] hover:bg-white/[0.14] border border-white/[0.1] text-[11px] font-medium text-[#DDD6FE] cursor-pointer transition-colors"
              >
                {clipboardBadge?.field === 'groq-key' && clipboardBadge.label === 'Copied!' ? (
                  <>
                    <Check className="w-3 h-3 text-emerald-300" />
                    <span className="text-emerald-300">Copied!</span>
                  </>
                ) : (
                  <>
                    <Copy className="w-3 h-3" />
                    <span>Copy</span>
                  </>
                )}
              </button>
              <button
                type="button"
                onClick={() => void handlePasteIntoField('groq-key', setGroqApiKey)}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[#8B5CF6]/20 hover:bg-[#8B5CF6]/35 border border-[#A78BFA]/35 text-[11px] font-medium text-[#EDE9FE] cursor-pointer transition-colors"
              >
                {clipboardBadge?.field === 'groq-key' && clipboardBadge.label === 'Pasted!' ? (
                  <>
                    <Check className="w-3 h-3 text-emerald-300" />
                    <span className="text-emerald-300">Pasted!</span>
                  </>
                ) : (
                  <>
                    <ClipboardPaste className="w-3 h-3" />
                    <span>Paste</span>
                  </>
                )}
              </button>
            </div>

            <div className="relative">
              <input
                id="admin-groq-api-key"
                type={showGroq ? 'text' : 'password'}
                autoComplete="off"
                value={groqApiKey}
                onChange={(e) => setGroqApiKey(e.target.value)}
                placeholder={
                  settings?.groqConfigured
                    ? 'Enter new Groq key to replace...'
                    : 'Paste gsk_... Groq API key'
                }
                className="w-full pr-10 pl-3.5 py-2.5 rounded-xl bg-[#06040E] border border-white/[0.1] text-xs font-mono text-white placeholder:text-[#5F5882] focus:outline-none focus:border-[#8B5CF6]"
              />
              <button
                type="button"
                onClick={() => setShowGroq((v) => !v)}
                aria-label={showGroq ? 'Hide Groq API Key' : 'Show Groq API Key'}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[#9E97C2] hover:text-white cursor-pointer"
              >
                {showGroq ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>

            <div className="flex items-center justify-between gap-2 text-[11px] text-[#8B84AD]">
              <span>{formatSourceLabel(settings?.groqSource || 'none')}</span>
              {settings?.groqSource === 'database' && (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleClearOverride('clearGroqApiKey', 'GROQ_API_KEY')}
                  className="inline-flex items-center gap-1 text-amber-300 hover:text-amber-200 cursor-pointer disabled:opacity-50"
                >
                  <RotateCcw className="w-3 h-3" />
                  <span>Reset</span>
                </button>
              )}
            </div>
          </div>

          {/* ELEVENLABS_API_KEY */}
          <div className="rounded-xl bg-[#0A0714]/80 border border-white/[0.08] p-4 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor="admin-elevenlabs-api-key"
                className="text-xs font-mono font-semibold text-[#DDD6FE]"
              >
                ELEVENLABS_API_KEY
              </label>
              <span
                className={`text-[10px] font-mono px-2 py-0.5 rounded-md ${
                  settings?.elevenLabsConfigured
                    ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                    : 'bg-amber-500/15 text-amber-300 border border-amber-500/30'
                }`}
              >
                {settings?.elevenLabsConfigured
                  ? `ACTIVE (${settings.elevenLabsPreview || 'configured'})`
                  : 'MISSING'}
              </span>
            </div>

            <div className="flex items-center justify-end gap-1.5">
              <button
                type="button"
                onClick={() =>
                  void handleCopyConfiguredKey('eleven-key', 'elevenlabs', elevenLabsApiKey)
                }
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white/[0.06] hover:bg-white/[0.14] border border-white/[0.1] text-[11px] font-medium text-[#DDD6FE] cursor-pointer transition-colors"
              >
                {clipboardBadge?.field === 'eleven-key' && clipboardBadge.label === 'Copied!' ? (
                  <>
                    <Check className="w-3 h-3 text-emerald-300" />
                    <span className="text-emerald-300">Copied!</span>
                  </>
                ) : (
                  <>
                    <Copy className="w-3 h-3" />
                    <span>Copy</span>
                  </>
                )}
              </button>
              <button
                type="button"
                onClick={() =>
                  void handlePasteIntoField('eleven-key', setElevenLabsApiKey)
                }
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[#8B5CF6]/20 hover:bg-[#8B5CF6]/35 border border-[#A78BFA]/35 text-[11px] font-medium text-[#EDE9FE] cursor-pointer transition-colors"
              >
                {clipboardBadge?.field === 'eleven-key' && clipboardBadge.label === 'Pasted!' ? (
                  <>
                    <Check className="w-3 h-3 text-emerald-300" />
                    <span className="text-emerald-300">Pasted!</span>
                  </>
                ) : (
                  <>
                    <ClipboardPaste className="w-3 h-3" />
                    <span>Paste</span>
                  </>
                )}
              </button>
            </div>

            <div className="relative">
              <input
                id="admin-elevenlabs-api-key"
                type={showElevenLabs ? 'text' : 'password'}
                autoComplete="off"
                value={elevenLabsApiKey}
                onChange={(e) => setElevenLabsApiKey(e.target.value)}
                placeholder={
                  settings?.elevenLabsConfigured
                    ? 'Enter new ElevenLabs key to replace...'
                    : 'Paste sk_... ElevenLabs API key'
                }
                className="w-full pr-10 pl-3.5 py-2.5 rounded-xl bg-[#06040E] border border-white/[0.1] text-xs font-mono text-white placeholder:text-[#5F5882] focus:outline-none focus:border-[#8B5CF6]"
              />
              <button
                type="button"
                onClick={() => setShowElevenLabs((v) => !v)}
                aria-label={
                  showElevenLabs ? 'Hide ElevenLabs API Key' : 'Show ElevenLabs API Key'
                }
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[#9E97C2] hover:text-white cursor-pointer"
              >
                {showElevenLabs ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>

            <div className="flex items-center justify-between gap-2 text-[11px] text-[#8B84AD]">
              <span>{formatSourceLabel(settings?.elevenLabsSource || 'none')}</span>
              {settings?.elevenLabsSource === 'database' && (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() =>
                    void handleClearOverride('clearElevenLabsApiKey', 'ELEVENLABS_API_KEY')
                  }
                  className="inline-flex items-center gap-1 text-amber-300 hover:text-amber-200 cursor-pointer disabled:opacity-50"
                >
                  <RotateCcw className="w-3 h-3" />
                  <span>Reset</span>
                </button>
              )}
            </div>
          </div>

          {/* ELEVENLABS_VOICE_ID */}
          <div className="rounded-xl bg-[#0A0714]/80 border border-white/[0.08] p-4 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor="admin-elevenlabs-voice-id"
                className="text-xs font-mono font-semibold text-[#DDD6FE]"
              >
                ELEVENLABS_VOICE_ID
              </label>
              <span
                className={`text-[10px] font-mono px-2 py-0.5 rounded-md ${
                  settings?.voiceDiagnostic?.status === 'paid_plan_required' ||
                  settings?.voiceDiagnostic?.status === 'quota_or_rate_limit' ||
                  settings?.voiceDiagnostic?.status === 'invalid_key' ||
                  settings?.voiceDiagnostic?.status === 'voice_not_found'
                    ? 'bg-amber-500/15 text-amber-300 border border-amber-500/30'
                    : 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                }`}
              >
                {settings?.voiceDiagnostic?.status === 'ok'
                  ? 'VERIFIED LIVE'
                  : settings?.voiceDiagnostic?.status === 'paid_plan_required'
                    ? 'PLAN BLOCKED (402)'
                    : settings?.voiceDiagnostic?.status === 'quota_or_rate_limit'
                      ? 'QUOTA EXCEEDED'
                      : 'FEMALE VOICE'}
              </span>
            </div>

            <div className="flex items-center justify-end gap-1.5">
              <button
                type="button"
                onClick={() =>
                  void writeTextToClipboard(
                    'voice-id',
                    elevenLabsVoiceId.trim() || settings?.elevenLabsVoiceId || ''
                  )
                }
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white/[0.06] hover:bg-white/[0.14] border border-white/[0.1] text-[11px] font-medium text-[#DDD6FE] cursor-pointer transition-colors"
              >
                {clipboardBadge?.field === 'voice-id' && clipboardBadge.label === 'Copied!' ? (
                  <>
                    <Check className="w-3 h-3 text-emerald-300" />
                    <span className="text-emerald-300">Copied!</span>
                  </>
                ) : (
                  <>
                    <Copy className="w-3 h-3" />
                    <span>Copy</span>
                  </>
                )}
              </button>
              <button
                type="button"
                onClick={() =>
                  void handlePasteIntoField('voice-id', (val) => {
                    voiceInputDirtyRef.current = true;
                    setElevenLabsVoiceId(val);
                  })
                }
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[#8B5CF6]/20 hover:bg-[#8B5CF6]/35 border border-[#A78BFA]/35 text-[11px] font-medium text-[#EDE9FE] cursor-pointer transition-colors"
              >
                {clipboardBadge?.field === 'voice-id' && clipboardBadge.label === 'Pasted!' ? (
                  <>
                    <Check className="w-3 h-3 text-emerald-300" />
                    <span className="text-emerald-300">Pasted!</span>
                  </>
                ) : (
                  <>
                    <ClipboardPaste className="w-3 h-3" />
                    <span>Paste</span>
                  </>
                )}
              </button>
            </div>

            <div className="flex items-center gap-1.5">
              <input
                id="admin-elevenlabs-voice-id"
                type="text"
                value={elevenLabsVoiceId}
                onChange={(e) => {
                  voiceInputDirtyRef.current = true;
                  setElevenLabsVoiceId(e.target.value);
                }}
                placeholder="hO2yZ8lxM3axUxL8OeKX"
                className="flex-1 min-w-0 px-3 py-2.5 rounded-xl bg-[#06040E] border border-white/[0.1] text-xs font-mono text-white placeholder:text-[#5F5882] focus:outline-none focus:border-[#8B5CF6]"
              />
              <button
                type="button"
                disabled={Boolean(switchingVoiceId) || saving || !elevenLabsVoiceId.trim()}
                onClick={() => void handleApplyVoiceIdLive(elevenLabsVoiceId)}
                className="px-2.5 py-2.5 rounded-xl bg-[#8B5CF6] hover:bg-[#7C3AED] text-[11px] font-semibold text-white whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
              >
                {switchingVoiceId === elevenLabsVoiceId.trim() ? 'Live...' : 'Apply Live'}
              </button>
              <button
                type="button"
                disabled={testingVoice || saving}
                onClick={() => void handleTestVoiceId(elevenLabsVoiceId.trim())}
                className="px-2.5 py-2.5 rounded-xl bg-white/[0.07] hover:bg-white/[0.13] border border-white/[0.1] text-[11px] font-semibold text-[#DDD6FE] whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
              >
                {testingVoice ? '...' : 'Test'}
              </button>
            </div>

            <div className="flex items-center justify-between gap-2 text-[11px] text-[#8B84AD]">
              <span>{formatSourceLabel(settings?.voiceIdSource || 'default')}</span>
              {settings?.voiceIdSource === 'database' && (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() =>
                    void handleClearOverride('clearElevenLabsVoiceId', 'ELEVENLABS_VOICE_ID')
                  }
                  className="inline-flex items-center gap-1 text-amber-300 hover:text-amber-200 cursor-pointer disabled:opacity-50"
                >
                  <RotateCcw className="w-3 h-3" />
                  <span>Reset</span>
                </button>
              )}
            </div>
          </div>
        </div>

        {/* Live Voice ID Switcher & Add-New Voice Library (Updates Live Without Restart) */}
        <div className="rounded-xl bg-[#0A0714]/85 border border-[#8B5CF6]/25 p-4 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h4 className="text-xs font-semibold text-white flex items-center gap-2">
                <Mic className="w-3.5 h-3.5 text-[#A78BFA]" />
                <span>Voice Library &amp; Live Voice ID Switcher (Add, Edit &amp; Switch Live)</span>
              </h4>
              <p className="text-[11px] text-[#9E97C2] mt-0.5">
                Add new ElevenLabs Voice IDs, edit existing IDs, or switch between saved voices
                immediately — applies live to WhatsApp replies &amp; voice notes without restarting.
              </p>
            </div>
            <span className="text-[10px] font-mono px-2.5 py-1 rounded-md bg-[#8B5CF6]/15 border border-[#8B5CF6]/35 text-[#DDD6FE]">
              Active:{' '}
              {settings?.savedVoiceIds?.find((v) => v.id === settings.elevenLabsVoiceId)?.label ||
                settings?.presetVoices?.find((p) => p.id === settings.elevenLabsVoiceId)
                  ?.characterName ||
                'Custom Voice'}{' '}
              ({settings?.elevenLabsVoiceId || 'hO2yZ8lxM3axUxL8OeKX'})
            </span>
          </div>

          {/* Add New Voice ID & Label Controls with Copy/Paste */}
          <div className="grid grid-cols-1 md:grid-cols-12 gap-2.5 items-end">
            <div className="md:col-span-5 space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-medium text-[#B8B2D8]">
                  New ElevenLabs Voice ID
                </span>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => void writeTextToClipboard('new-voice-id', newVoiceIdInput)}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-white/[0.06] hover:bg-white/[0.14] border border-white/[0.1] text-[10px] font-medium text-[#DDD6FE] cursor-pointer"
                  >
                    {clipboardBadge?.field === 'new-voice-id' &&
                    clipboardBadge.label === 'Copied!' ? (
                      <>
                        <Check className="w-2.5 h-2.5 text-emerald-300" />
                        <span className="text-emerald-300">Copied!</span>
                      </>
                    ) : (
                      <>
                        <Copy className="w-2.5 h-2.5" />
                        <span>Copy</span>
                      </>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handlePasteIntoField('new-voice-id', setNewVoiceIdInput)}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-[#8B5CF6]/20 hover:bg-[#8B5CF6]/35 border border-[#A78BFA]/35 text-[10px] font-medium text-[#EDE9FE] cursor-pointer"
                  >
                    {clipboardBadge?.field === 'new-voice-id' &&
                    clipboardBadge.label === 'Pasted!' ? (
                      <>
                        <Check className="w-2.5 h-2.5 text-emerald-300" />
                        <span className="text-emerald-300">Pasted!</span>
                      </>
                    ) : (
                      <>
                        <ClipboardPaste className="w-2.5 h-2.5" />
                        <span>Paste</span>
                      </>
                    )}
                  </button>
                </div>
              </div>
              <input
                type="text"
                value={newVoiceIdInput}
                onChange={(e) => setNewVoiceIdInput(e.target.value)}
                placeholder="Paste new ElevenLabs Voice ID (e.g. hO2yZ8lxM3axUxL8OeKX)"
                aria-label="New ElevenLabs Voice ID"
                className="w-full px-3 py-2 rounded-xl bg-[#06040E] border border-white/[0.1] text-xs font-mono text-white placeholder:text-[#5F5882] focus:outline-none focus:border-[#8B5CF6]"
              />
            </div>

            <div className="md:col-span-4 space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-medium text-[#B8B2D8]">
                  Voice Character / Label Key
                </span>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => void writeTextToClipboard('new-voice-label', newVoiceLabelInput)}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-white/[0.06] hover:bg-white/[0.14] border border-white/[0.1] text-[10px] font-medium text-[#DDD6FE] cursor-pointer"
                  >
                    {clipboardBadge?.field === 'new-voice-label' &&
                    clipboardBadge.label === 'Copied!' ? (
                      <>
                        <Check className="w-2.5 h-2.5 text-emerald-300" />
                        <span className="text-emerald-300">Copied!</span>
                      </>
                    ) : (
                      <>
                        <Copy className="w-2.5 h-2.5" />
                        <span>Copy</span>
                      </>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      void handlePasteIntoField('new-voice-label', setNewVoiceLabelInput)
                    }
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-[#8B5CF6]/20 hover:bg-[#8B5CF6]/35 border border-[#A78BFA]/35 text-[10px] font-medium text-[#EDE9FE] cursor-pointer"
                  >
                    {clipboardBadge?.field === 'new-voice-label' &&
                    clipboardBadge.label === 'Pasted!' ? (
                      <>
                        <Check className="w-2.5 h-2.5 text-emerald-300" />
                        <span className="text-emerald-300">Pasted!</span>
                      </>
                    ) : (
                      <>
                        <ClipboardPaste className="w-2.5 h-2.5" />
                        <span>Paste</span>
                      </>
                    )}
                  </button>
                </div>
              </div>
              <input
                type="text"
                value={newVoiceLabelInput}
                onChange={(e) => setNewVoiceLabelInput(e.target.value)}
                placeholder="Voice Character Name (e.g. Zoya / Cute Girl)"
                aria-label="New Voice Label"
                className="w-full px-3 py-2 rounded-xl bg-[#06040E] border border-white/[0.1] text-xs text-white placeholder:text-[#5F5882] focus:outline-none focus:border-[#8B5CF6]"
              />
            </div>

            <div className="md:col-span-3 flex items-center gap-1.5">
              <button
                type="button"
                disabled={!newVoiceIdInput.trim() || Boolean(switchingVoiceId) || saving}
                onClick={() => void handleAddNewVoiceId(true)}
                className="flex-1 inline-flex items-center justify-center gap-1 px-3 py-2 rounded-xl bg-[#8B5CF6] hover:bg-[#7C3AED] text-xs font-semibold text-white whitespace-nowrap cursor-pointer disabled:opacity-50"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add &amp; Use Live</span>
              </button>
              <button
                type="button"
                disabled={!newVoiceIdInput.trim() || Boolean(switchingVoiceId) || saving}
                onClick={() => void handleAddNewVoiceId(false)}
                className="px-3 py-2 rounded-xl bg-white/[0.06] hover:bg-white/[0.12] border border-white/[0.1] text-xs font-medium text-[#D5D0ED] whitespace-nowrap cursor-pointer disabled:opacity-50"
              >
                Save
              </button>
            </div>
          </div>

          {/* Saved Voice IDs (Click to Switch Live, Copy, Edit, or Remove) */}
          <div className="space-y-2">
            <div className="text-[11px] font-medium text-[#B8B2D8]">
              Saved Voice IDs (Click to Switch Live, Copy, or Edit Character Name)
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
              {(settings?.savedVoiceIds || []).map((entry) => {
                const isLive = settings?.elevenLabsVoiceId === entry.id;
                const isBusy = switchingVoiceId === entry.id;
                const isEditingThis = editingVoiceOriginalId === entry.id;

                if (isEditingThis) {
                  return (
                    <div
                      key={entry.id}
                      className="rounded-xl p-3 border border-[#A78BFA]/70 bg-[#130D24] space-y-2"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[11px] font-semibold text-[#DDD6FE]">
                          Edit Voice ID &amp; Character Name
                        </span>
                        <button
                          type="button"
                          onClick={cancelEditingVoiceId}
                          aria-label="Cancel Voice ID edit"
                          className="p-1 rounded-md text-[#9E97C2] hover:text-white cursor-pointer"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </div>
                      <input
                        type="text"
                        value={editingVoiceIdValue}
                        onChange={(e) => setEditingVoiceIdValue(e.target.value)}
                        placeholder="ElevenLabs Voice ID"
                        aria-label="Edit ElevenLabs Voice ID"
                        className="w-full px-2.5 py-1.5 rounded-lg bg-[#06040E] border border-white/[0.15] text-xs font-mono text-white focus:outline-none focus:border-[#8B5CF6]"
                      />
                      <input
                        type="text"
                        value={editingVoiceLabelValue}
                        onChange={(e) => setEditingVoiceLabelValue(e.target.value)}
                        placeholder="Character Name (e.g. Zoya / Gigi)"
                        aria-label="Edit Voice Character Name"
                        className="w-full px-2.5 py-1.5 rounded-lg bg-[#06040E] border border-white/[0.15] text-xs text-white focus:outline-none focus:border-[#8B5CF6]"
                      />
                      <div className="flex items-center gap-1.5 pt-0.5">
                        <button
                          type="button"
                          disabled={
                            !editingVoiceIdValue.trim() || Boolean(switchingVoiceId) || saving
                          }
                          onClick={() => void handleSaveEditedVoiceId(true)}
                          className="flex-1 inline-flex items-center justify-center gap-1 px-2.5 py-1.5 rounded-lg bg-[#8B5CF6] hover:bg-[#7C3AED] text-[11px] font-semibold text-white cursor-pointer disabled:opacity-50"
                        >
                          <Check className="w-3 h-3" />
                          <span>{isBusy ? 'Saving...' : 'Save & Use Live'}</span>
                        </button>
                        <button
                          type="button"
                          disabled={Boolean(switchingVoiceId) || saving}
                          onClick={cancelEditingVoiceId}
                          className="px-2.5 py-1.5 rounded-lg bg-white/[0.06] hover:bg-white/[0.12] border border-white/[0.1] text-[11px] text-[#D5D0ED] cursor-pointer disabled:opacity-50"
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  );
                }

                return (
                  <div
                    key={entry.id}
                    className={`flex items-center justify-between gap-2 rounded-xl px-3 py-2 border transition-colors ${
                      isLive
                        ? 'bg-[#8B5CF6]/15 border-[#A78BFA]/65'
                        : 'bg-[#06040E]/90 border-white/[0.08]'
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-semibold text-white truncate">
                          {entry.label}
                        </span>
                        {isLive && (
                          <span className="text-[9px] font-mono px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/35 shrink-0">
                            LIVE
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] font-mono text-[#9E97C2] truncate">{entry.id}</div>
                    </div>

                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={() => void writeTextToClipboard(`saved-${entry.id}`, entry.id)}
                        aria-label={`Copy Voice ID ${entry.id}`}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-white/[0.06] hover:bg-white/[0.14] border border-white/[0.08] text-[11px] font-medium text-[#DDD6FE] cursor-pointer"
                      >
                        {clipboardBadge?.field === `saved-${entry.id}` &&
                        clipboardBadge.label === 'Copied!' ? (
                          <>
                            <Check className="w-3 h-3 text-emerald-300" />
                            <span className="text-emerald-300">Copied!</span>
                          </>
                        ) : (
                          <>
                            <Copy className="w-3 h-3" />
                            <span>Copy</span>
                          </>
                        )}
                      </button>
                      {!isLive && (
                        <button
                          type="button"
                          disabled={Boolean(switchingVoiceId) || saving}
                          onClick={() => void handleApplyVoiceIdLive(entry.id, entry.label)}
                          className="px-2.5 py-1 rounded-lg bg-[#8B5CF6]/80 hover:bg-[#8B5CF6] text-[11px] font-semibold text-white cursor-pointer disabled:opacity-50"
                        >
                          {isBusy ? '...' : 'Use Live'}
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={Boolean(switchingVoiceId) || saving}
                        onClick={() => startEditingVoiceId(entry)}
                        aria-label={`Edit Voice ID ${entry.id}`}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-white/[0.06] hover:bg-white/[0.14] border border-white/[0.08] text-[11px] font-medium text-[#DDD6FE] cursor-pointer disabled:opacity-50"
                      >
                        <Pencil className="w-3 h-3" />
                        <span>Edit</span>
                      </button>
                      {entry.id !== 'hO2yZ8lxM3axUxL8OeKX' && (
                        <button
                          type="button"
                          disabled={Boolean(switchingVoiceId) || saving}
                          onClick={() => void handleRemoveSavedVoiceId(entry.id)}
                          aria-label={`Remove Voice ID ${entry.id}`}
                          className="p-1.5 rounded-lg bg-white/[0.05] hover:bg-rose-500/20 text-[#9E97C2] hover:text-rose-300 cursor-pointer disabled:opacity-50"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Built-In Female Voice Characters */}
          {settings?.presetVoices && settings.presetVoices.length > 0 && (
            <div className="space-y-2 pt-2 border-t border-white/[0.06]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-[11px] font-medium text-[#B8B2D8]">
                  Voice Characters (Click to Switch Live · Cute / Playful Video Style &amp; Natural)
                </div>
                <span className="text-[10px] text-[#8D85B8]">
                  Character names match WhatsApp <code className="text-[#C4B5FD]">.jarvis voice</code>
                </span>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                {settings.presetVoices.map((preset) => {
                  const isLive = settings?.elevenLabsVoiceId === preset.id;
                  const displayName = preset.characterName || preset.label.split(' (')[0];
                  const subtitle =
                    preset.label.includes('(') && preset.label.endsWith(')')
                      ? preset.label.slice(preset.label.indexOf('(') + 1, -1)
                      : preset.description;
                  return (
                    <div
                      key={preset.presetKey}
                      className={`rounded-xl px-3 py-2 border transition-colors ${
                        isLive
                          ? 'bg-[#8B5CF6]/20 border-[#A78BFA]/70 text-white'
                          : 'bg-[#06040E]/90 border-white/[0.08] hover:border-[#8B5CF6]/45 text-[#D5D0ED]'
                      }`}
                    >
                      <button
                        type="button"
                        disabled={Boolean(switchingVoiceId) || saving}
                        onClick={() => void handleApplyVoiceIdLive(preset.id, preset.label)}
                        title={`${preset.description} (${preset.id})`}
                        className="w-full text-left cursor-pointer disabled:opacity-50"
                      >
                        <div className="flex items-center justify-between gap-1.5">
                          <span className="text-xs font-semibold truncate">{displayName}</span>
                          <div className="flex items-center gap-1 shrink-0">
                            {preset.isVideoStyle && (
                              <span className="text-[9px] font-semibold uppercase tracking-wide px-1.5 py-0.5 rounded bg-pink-500/20 text-pink-300 border border-pink-500/35">
                                Video Style
                              </span>
                            )}
                            {isLive && (
                              <span className="text-[9px] font-mono px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/35">
                                LIVE
                              </span>
                            )}
                          </div>
                        </div>
                        <div className="text-[10px] text-[#9E97C2] truncate mt-0.5">{subtitle}</div>
                      </button>
                      <div className="mt-1.5 pt-1.5 border-t border-white/[0.06] flex items-center justify-between gap-2">
                        <span className="text-[10px] font-mono text-[#8D85B8] truncate">
                          {preset.id}
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            void writeTextToClipboard(`preset-${preset.presetKey}`, preset.id)
                          }
                          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-white/[0.06] hover:bg-white/[0.14] text-[10px] font-medium text-[#DDD6FE] shrink-0 cursor-pointer"
                        >
                          {clipboardBadge?.field === `preset-${preset.presetKey}` &&
                          clipboardBadge.label === 'Copied!' ? (
                            <>
                              <Check className="w-2.5 h-2.5 text-emerald-300" />
                              <span className="text-emerald-300">Copied!</span>
                            </>
                          ) : (
                            <>
                              <Copy className="w-2.5 h-2.5" />
                              <span>Copy ID</span>
                            </>
                          )}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {settings?.voiceDiagnostic &&
          settings.voiceDiagnostic.status !== 'untested' &&
          settings.voiceDiagnostic.status !== 'ok' && (
            <div className="flex items-start gap-2.5 text-xs rounded-xl px-3.5 py-3 border text-amber-200 bg-amber-500/10 border-amber-500/30">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-300" />
              <div className="space-y-0.5">
                <div className="font-semibold">
                  ElevenLabs Voice Notice ({settings.voiceDiagnostic.requestedVoiceId})
                </div>
                <p className="text-[11px] text-amber-100/90 leading-relaxed">
                  {settings.voiceDiagnostic.message}
                </p>
              </div>
            </div>
          )}

        {pipelineDiagnostic && (
          <div className="rounded-xl bg-[#0A0714]/90 border border-white/[0.1] p-4 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-semibold text-white">
                4-Stage Voice Pipeline Diagnostic ({pipelineDiagnostic.mapping.characterLabel} ·{' '}
                <span className="font-mono text-[#C4B5FD]">{pipelineDiagnostic.mapping.voiceId}</span>)
              </span>
              <span
                className={`text-[10px] font-mono px-2 py-0.5 rounded border ${
                  pipelineDiagnostic.ok
                    ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                    : 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                }`}
              >
                {pipelineDiagnostic.ok ? 'ALL 4 STAGES PASSED' : 'ACTION REQUIRED'}
              </span>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-2 text-[11px]">
              <div className="rounded-lg bg-[#06040E] border border-white/[0.06] p-2.5 space-y-1">
                <div className="font-mono text-[10px] text-[#9E97C2]">1. KEYS &amp; VOICE MAP</div>
                <div className="text-white font-semibold">
                  Groq: {pipelineDiagnostic.keys.groqSource.toUpperCase()} · EL:{' '}
                  {pipelineDiagnostic.keys.elevenLabsSource.toUpperCase()}
                </div>
                <div className="font-mono text-[10px] text-emerald-300 truncate">
                  Exact ID: {pipelineDiagnostic.mapping.exactMatch ? 'MATCHED' : 'MISMATCH'}
                </div>
              </div>
              <div className="rounded-lg bg-[#06040E] border border-white/[0.06] p-2.5 space-y-1">
                <div className="font-mono text-[10px] text-[#9E97C2]">2. GROQ URDU REPLY</div>
                <div
                  className={`font-semibold ${
                    pipelineDiagnostic.groq.ok ? 'text-emerald-300' : 'text-rose-300'
                  }`}
                >
                  {pipelineDiagnostic.groq.ok ? 'OK (Generated)' : 'FAILED'}
                </div>
                <div className="text-[10px] text-[#B8B2D8] truncate">
                  {pipelineDiagnostic.groq.replyPreview || pipelineDiagnostic.groq.error || '-'}
                </div>
              </div>
              <div className="rounded-lg bg-[#06040E] border border-white/[0.06] p-2.5 space-y-1">
                <div className="font-mono text-[10px] text-[#9E97C2]">3. ELEVENLABS TTS</div>
                <div
                  className={`font-semibold ${
                    pipelineDiagnostic.elevenlabs.ok ? 'text-emerald-300' : 'text-amber-300'
                  }`}
                >
                  HTTP {pipelineDiagnostic.elevenlabs.httpStatus ?? 'ERR'} ·{' '}
                  {pipelineDiagnostic.elevenlabs.mp3Bytes} B MP3
                </div>
                <div className="text-[10px] text-[#B8B2D8] truncate">
                  {pipelineDiagnostic.elevenlabs.diagnostic.status}
                </div>
              </div>
              <div className="rounded-lg bg-[#06040E] border border-white/[0.06] p-2.5 space-y-1">
                <div className="font-mono text-[10px] text-[#9E97C2]">4. WHATSAPP OGG/OPUS</div>
                <div
                  className={`font-semibold ${
                    pipelineDiagnostic.whatsappFormat.ok ? 'text-emerald-300' : 'text-[#9E97C2]'
                  }`}
                >
                  {pipelineDiagnostic.whatsappFormat.ok
                    ? `${pipelineDiagnostic.whatsappFormat.oggBytes} B · ${pipelineDiagnostic.whatsappFormat.seconds}s PTT`
                    : pipelineDiagnostic.whatsappFormat.ffmpegAvailable
                      ? 'FFmpeg Ready (Waiting MP3)'
                      : 'FFmpeg Missing'}
                </div>
                <div className="font-mono text-[10px] text-[#8D85B8] truncate">
                  {pipelineDiagnostic.whatsappFormat.error || pipelineDiagnostic.whatsappFormat.mimetype}
                </div>
              </div>
            </div>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-4 pt-2">
          <div className="text-[11px] text-[#9E97C2]">
            {settings?.updatedAt ? (
              <span>
                Last saved:{' '}
                <span className="font-mono text-[#D5D0ED]">
                  {new Date(settings.updatedAt).toLocaleString()}
                </span>
              </span>
            ) : (
              <span>Persists across server restarts and Railway redeploys automatically.</span>
            )}
            {settings?.railwayApiConfigured && (
              <span className="ml-2 text-emerald-300">· Railway Variable Sync Enabled</span>
            )}
          </div>

          <button
            type="submit"
            disabled={saving || Boolean(togglingMode) || togglingIb}
            className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-gradient-to-r from-[#8B5CF6] to-[#7C3AED] hover:from-[#9D74F7] hover:to-[#8B5CF6] text-sm font-semibold text-white transition-all whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
          >
            <Save className="w-4 h-4" />
            <span>{saving ? 'Applying...' : 'Save & Apply'}</span>
          </button>
        </div>

        {feedback && (
          <div
            className={`flex items-center gap-2 text-xs rounded-xl px-3.5 py-2.5 border ${
              feedback.type === 'ok'
                ? 'text-emerald-300 bg-emerald-500/10 border-emerald-500/25'
                : 'text-rose-300 bg-rose-500/10 border-rose-500/25'
            }`}
          >
            {feedback.type === 'ok' ? (
              <CheckCircle2 className="w-4 h-4 shrink-0" />
            ) : (
              <AlertTriangle className="w-4 h-4 shrink-0" />
            )}
            <span>{feedback.text}</span>
          </div>
        )}
      </form>
    </section>
  );
}
