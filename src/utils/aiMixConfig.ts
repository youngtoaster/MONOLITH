export type AiMixProvider = 'openai' | 'anthropic' | 'gemini' | 'ollama' | 'custom' | 'builtin';

export interface AiMixConfig {
  enabled: boolean;
  provider: AiMixProvider;
  apiKey: string;
  model: string;
  customEndpoint: string;
  keepOriginalBackupTrack: boolean;
}

export const AI_MIX_STORAGE_KEY = 'monolith.aiMixConfig.v1';

export const AI_PROVIDER_SPECS: Record<
  AiMixProvider,
  {
    label: string;
    defaultModel: string;
    quickModels: string[];
    defaultEndpoint: string;
    requiresKey: boolean;
    hint: string;
  }
> = {
  openai: {
    label: 'OpenAI (GPT)',
    defaultModel: 'gpt-4o-mini',
    quickModels: ['gpt-4o-mini', 'gpt-4.1-mini', 'gpt-4o'],
    defaultEndpoint: 'https://api.openai.com/v1/chat/completions',
    requiresKey: true,
    hint: 'Connects with your OpenAI API key (stored locally on this PC only).',
  },
  anthropic: {
    label: 'Anthropic Claude',
    defaultModel: 'claude-3-5-sonnet-latest',
    quickModels: ['claude-3-5-sonnet-latest', 'claude-3-7-sonnet-latest', 'claude-3-5-haiku-latest'],
    defaultEndpoint: 'https://api.anthropic.com/v1/messages',
    requiresKey: true,
    hint: 'Connects directly to Anthropic Claude Messages API.',
  },
  gemini: {
    label: 'Google Gemini',
    defaultModel: 'gemini-2.5-flash',
    quickModels: ['gemini-2.5-flash', 'gemini-2.5-pro'],
    defaultEndpoint: 'https://generativelanguage.googleapis.com/v1beta',
    requiresKey: true,
    hint: 'Connects directly using a Google AI Studio / Gemini API key.',
  },
  ollama: {
    label: 'Ollama / LM Studio (Local)',
    defaultModel: 'llama3.2',
    quickModels: ['llama3.2', 'qwen2.5', 'mistral'],
    defaultEndpoint: 'http://127.0.0.1:11434/v1/chat/completions',
    requiresKey: false,
    hint: 'Runs 100% locally via Ollama or LM Studio OpenAI-compatible server.',
  },
  custom: {
    label: 'Custom OpenAI-Compatible',
    defaultModel: 'openai/gpt-4o-mini',
    quickModels: ['openai/gpt-4o-mini', 'anthropic/claude-3.5-sonnet'],
    defaultEndpoint: 'https://openrouter.ai/api/v1/chat/completions',
    requiresKey: true,
    hint: 'Works with OpenRouter, Groq, Together, or any OpenAI chat-completions URL.',
  },
  builtin: {
    label: 'Monolith Built-In Mix Engineer (Offline)',
    defaultModel: 'monolith-studio-dsp-v1',
    quickModels: ['monolith-studio-dsp-v1'],
    defaultEndpoint: '',
    requiresKey: false,
    hint: 'Deterministic offline studio mix designer using Monolith DSP chains—no API key needed.',
  },
};

export const DEFAULT_AI_MIX_CONFIG: AiMixConfig = {
  enabled: false,
  provider: 'openai',
  apiKey: '',
  model: 'gpt-4o-mini',
  customEndpoint: '',
  keepOriginalBackupTrack: true,
};

export function loadAiMixConfig(): AiMixConfig {
  try {
    if (typeof localStorage === 'undefined') return { ...DEFAULT_AI_MIX_CONFIG };
    const raw = localStorage.getItem(AI_MIX_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_AI_MIX_CONFIG };
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_AI_MIX_CONFIG };
    const provider: AiMixProvider =
      typeof parsed.provider === 'string' && parsed.provider in AI_PROVIDER_SPECS
        ? (parsed.provider as AiMixProvider)
        : DEFAULT_AI_MIX_CONFIG.provider;
    return {
      enabled: Boolean(parsed.enabled),
      provider,
      apiKey: typeof parsed.apiKey === 'string' ? parsed.apiKey : '',
      model:
        typeof parsed.model === 'string' && parsed.model.trim()
          ? parsed.model.trim()
          : AI_PROVIDER_SPECS[provider].defaultModel,
      customEndpoint: typeof parsed.customEndpoint === 'string' ? parsed.customEndpoint : '',
      keepOriginalBackupTrack:
        typeof parsed.keepOriginalBackupTrack === 'boolean' ? parsed.keepOriginalBackupTrack : true,
    };
  } catch {
    return { ...DEFAULT_AI_MIX_CONFIG };
  }
}

export function saveAiMixConfig(config: AiMixConfig): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(AI_MIX_STORAGE_KEY, JSON.stringify(config));
  } catch {
    // Ignore storage failures cleanly
  }
}
