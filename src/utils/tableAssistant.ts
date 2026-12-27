import type { PartId } from '../components/CharacterModel';
import { DAMAGE_TABLE_PARTS, type ExtractedRange } from './imageScanner';

export type TableEditState = {
  damages: Record<PartId, string>;
  ranges: ExtractedRange[];
  selectedRangeIndex: number;
};

export type TableEditResult = {
  nextState: TableEditState;
  changed: boolean;
};

export type ApiProviderId =
  | 'gemini'
  | 'openai'
  | 'openrouter'
  | 'groq'
  | 'deepseek'
  | 'anthropic'
  | 'custom';

type ApiProtocol = 'gemini' | 'openai-compatible' | 'anthropic';

export type ApiProviderConfig = {
  id: ApiProviderId;
  label: string;
  protocol: ApiProtocol;
  defaultEndpoint: string;
  defaultModel: string;
  requiresKey: boolean;
  supportsJsonFormat: boolean;
};

export const API_PROVIDER_LIST: ApiProviderConfig[] = [
  {
    id: 'gemini',
    label: 'Google Gemini',
    protocol: 'gemini',
    defaultEndpoint: 'https://generativelanguage.googleapis.com/v1beta',
    defaultModel: 'gemini-2.5-flash',
    requiresKey: true,
    supportsJsonFormat: true,
  },
  {
    id: 'openai',
    label: 'OpenAI',
    protocol: 'openai-compatible',
    defaultEndpoint: 'https://api.openai.com/v1/chat/completions',
    defaultModel: 'gpt-4o-mini',
    requiresKey: true,
    supportsJsonFormat: true,
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    protocol: 'openai-compatible',
    defaultEndpoint: 'https://openrouter.ai/api/v1/chat/completions',
    defaultModel: 'google/gemini-2.5-flash',
    requiresKey: true,
    supportsJsonFormat: false,
  },
  {
    id: 'groq',
    label: 'Groq',
    protocol: 'openai-compatible',
    defaultEndpoint: 'https://api.groq.com/openai/v1/chat/completions',
    defaultModel: 'llama-3.3-70b-versatile',
    requiresKey: true,
    supportsJsonFormat: true,
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    protocol: 'openai-compatible',
    defaultEndpoint: 'https://api.deepseek.com/chat/completions',
    defaultModel: 'deepseek-chat',
    requiresKey: true,
    supportsJsonFormat: true,
  },
  {
    id: 'anthropic',
    label: 'Anthropic Claude',
    protocol: 'anthropic',
    defaultEndpoint: 'https://api.anthropic.com/v1/messages',
    defaultModel: 'claude-haiku-5-5',
    requiresKey: true,
    supportsJsonFormat: false,
  },
  {
    id: 'custom',
    label: 'Custom (OpenAI API)',
    protocol: 'openai-compatible',
    defaultEndpoint: '',
    defaultModel: 'gpt-4o-mini',
    requiresKey: false,
    supportsJsonFormat: false,
  },
];

export const API_PROVIDERS: Record<ApiProviderId, ApiProviderConfig> = Object.fromEntries(
  API_PROVIDER_LIST.map((p) => [p.id, p])
) as Record<ApiProviderId, ApiProviderConfig>;

export function detectProviderFromKey(
  rawKey: string,
  currentProvider: ApiProviderId
): ApiProviderId | null {
  const key = rawKey.trim();
  if (!key) return null;
  if (key.startsWith('sk-ant-')) return 'anthropic';
  if (key.startsWith('sk-or-')) return 'openrouter';
  if (key.startsWith('gsk_')) return 'groq';
  if (key.startsWith('AIza') || key.startsWith('AQ.')) return 'gemini';
  if (key.startsWith('sk-') && currentProvider === 'gemini') return 'openai';
  return null;
}

const VALID_PARTS = new Set<PartId>(DAMAGE_TABLE_PARTS);

function sanitizeNumberString(val: unknown): string | null {
  if (typeof val === 'number') {
    if (!Number.isFinite(val) || val < 0) return null;
    return parseFloat(val.toFixed(2)).toString();
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (trimmed === '') return '';
    if (!/^\d+(\.\d+)?$/.test(trimmed)) return null;
    const num = parseFloat(trimmed);
    if (!Number.isFinite(num) || num < 0) return null;
    return parseFloat(num.toFixed(2)).toString();
  }
  return null;
}

function sanitizeDistanceString(val: unknown, mode = 'mp'): string | undefined {
  if (val === null || val === undefined) return undefined;
  if (typeof val === 'string') {
    const trimmed = val.trim().toLowerCase();
    if (trimmed === '∞' || trimmed === 'infinity') {
      return mode === 'br' ? '1000' : '300';
    }
  }
  const s = sanitizeNumberString(val);
  if (s === null || s === '') return undefined;
  return s;
}

function extractJsonText(rawText: string): string {
  const trimmed = rawText.trim();
  const fencedMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fencedMatch?.[1]) {
    return fencedMatch[1].trim();
  }
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return trimmed.slice(firstBrace, lastBrace + 1);
  }
  return trimmed;
}

function applyParsedTablePatch(current: TableEditState, rawJson: string, mode = 'mp'): TableEditResult {
  const parsed = JSON.parse(extractJsonText(rawJson)) as {
    damages?: Partial<Record<string, unknown>>;
    ranges?: Array<{
      rangeIndex?: unknown;
      from?: unknown;
      to?: unknown;
      damages?: Partial<Record<string, unknown>>;
    }>;
    selectedRangeIndex?: unknown;
  };

  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Invalid JSON response');
  }

  let nextRanges: ExtractedRange[] = current.ranges.map((r) => ({
    ...r,
    damages: { ...r.damages },
  }));
  let nextSelectedIdx = current.selectedRangeIndex;
  let nextDamages: Record<PartId, string> = { ...current.damages };
  let changed = false;

  if (Array.isArray(parsed.ranges)) {
    const sanitizedRanges: ExtractedRange[] = [];
    parsed.ranges.forEach((rawRange, idx) => {
      if (!rawRange || typeof rawRange !== 'object') return;
      const origRange =
        (typeof rawRange.rangeIndex === 'number' &&
          Number.isInteger(rawRange.rangeIndex) &&
          rawRange.rangeIndex >= 1
          ? current.ranges[rawRange.rangeIndex - 1]
          : undefined) || current.ranges[idx];
      const baseDamages: Record<PartId, string> = origRange
        ? { ...origRange.damages }
        : { head: '', chest: '', stomach: '', upper_arm: '', lower_arm: '', leg: '' };

      if (rawRange.damages && typeof rawRange.damages === 'object') {
        for (const [k, v] of Object.entries(rawRange.damages)) {
          if (VALID_PARTS.has(k as PartId)) {
            const cleanVal = sanitizeNumberString(v);
            if (cleanVal !== null) {
              baseDamages[k as PartId] = cleanVal;
            }
          }
        }
      }

      const fromVal =
        'from' in rawRange ? sanitizeDistanceString(rawRange.from, mode) : origRange?.from;
      const toVal =
        'to' in rawRange ? sanitizeDistanceString(rawRange.to, mode) : origRange?.to;

      sanitizedRanges.push({
        rangeIndex: idx + 1,
        ...(fromVal !== undefined ? { from: fromVal } : {}),
        ...(toVal !== undefined ? { to: toVal } : {}),
        damages: baseDamages,
      });
    });

    nextRanges = sanitizedRanges;
    changed = true;

    if (typeof parsed.selectedRangeIndex === 'number' && Number.isInteger(parsed.selectedRangeIndex)) {
      nextSelectedIdx = parsed.selectedRangeIndex;
    }
    if (nextRanges.length === 0) {
      nextSelectedIdx = 0;
    } else {
      nextSelectedIdx = Math.max(0, Math.min(nextRanges.length - 1, nextSelectedIdx));
      nextDamages = { ...nextRanges[nextSelectedIdx].damages };
    }
  }

  if (parsed.damages && typeof parsed.damages === 'object') {
    for (const [k, v] of Object.entries(parsed.damages)) {
      if (VALID_PARTS.has(k as PartId)) {
        const cleanVal = sanitizeNumberString(v);
        if (cleanVal !== null && cleanVal !== nextDamages[k as PartId]) {
          nextDamages[k as PartId] = cleanVal;
          changed = true;
        }
      }
    }

    if (nextRanges.length > 0 && nextRanges[nextSelectedIdx]) {
      nextRanges[nextSelectedIdx] = {
        ...nextRanges[nextSelectedIdx],
        damages: { ...nextDamages },
      };
    }
  }

  if (
    !Array.isArray(parsed.ranges) &&
    typeof parsed.selectedRangeIndex === 'number' &&
    Number.isInteger(parsed.selectedRangeIndex) &&
    nextRanges.length > 0
  ) {
    const clamped = Math.max(0, Math.min(nextRanges.length - 1, parsed.selectedRangeIndex));
    if (clamped !== nextSelectedIdx) {
      nextSelectedIdx = clamped;
      nextDamages = { ...nextRanges[clamped].damages };
      changed = true;
    }
  }

  return {
    nextState: {
      damages: nextDamages,
      ranges: nextRanges,
      selectedRangeIndex: nextSelectedIdx,
    },
    changed,
  };
}

function buildSystemPrompt(): string {
  return [
    'You are a silent JSON damage-table editor for Call of Duty: Mobile (CODM STK Ratio calculator).',
    'Your ONLY task is to apply the user instruction to the current damage state and return STRICT JSON only.',
    'Do NOT include any explanation, markdown fences, greetings, or conversational text.',
    'Body part keys MUST be exact:',
    '- "head" (đầu / mũ)',
    '- "chest" (ngực / thân trên)',
    '- "stomach" (bụng / thân dưới)',
    '- "upper_arm" (bắp tay / cánh tay trên)',
    '- "lower_arm" (cẳng tay / cánh tay dưới)',
    '- "leg" (chân / đùi)',
    'Note: If the user says "tay" or "arms" without specifying upper/lower, update BOTH "upper_arm" and "lower_arm".',
    'Range numbers from users are 1-based ("Range 1", "tầm 1", "cột 1") -> index 0 in the 0-based "ranges" array.',
    'Rules:',
    '1. When ranges array is non-empty and the user edits any range(s), distances (from/to), adds/deletes ranges, or edits active range parts: return the complete updated "ranges" array (1-based rangeIndex, string/number damages) AND keep "damages" equal to ranges[selectedRangeIndex].damages.',
    '2. When ranges array is empty and user only modifies individual body part values: return updated "damages" object with all 6 keys (keeping untouched parts as-is).',
    '3. When ranges array is empty and user explicitly creates a multi-range table: return the full "ranges" array and set "selectedRangeIndex": 0.',
    '4. Support arithmetic/percentage edits (e.g. "+5", "-10%", "* 1.2", "copy range 1 to range 2") accurately, rounding numbers cleanly up to 2 decimals as strings or numbers.',
    '5. In "mp" mode, final range "to" of "300" means infinity (∞); in "br" mode, final range "to" of "1000" means infinity (∞). Any other numeric end is a finite max range.',
    '6. Output raw JSON object with shape: {"damages": {...}, "ranges": [...], "selectedRangeIndex": number}. Omit "ranges" only when ranges should remain empty [].',
  ].join('\n');
}

function buildProviderRequest(params: {
  config: ApiProviderConfig;
  apiKey: string;
  model: string;
  customEndpoint: string;
  systemPrompt: string;
  userPayload: string;
}): {
  url: string;
  headers: Record<string, string>;
  body: string;
  extractText: (data: unknown) => string | undefined;
} {
  const { config, apiKey, model, customEndpoint, systemPrompt, userPayload } = params;
  const cleanKey = apiKey.trim();
  const cleanEndpoint = customEndpoint.trim();

  if (config.protocol === 'gemini') {
    const url = cleanEndpoint
      ? cleanEndpoint.includes('{model}')
        ? cleanEndpoint.replace('{model}', encodeURIComponent(model))
        : cleanEndpoint
      : cleanKey.startsWith('AQ.')
        ? `https://aiplatform.googleapis.com/v1/publishers/google/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(cleanKey)}`
        : `${config.defaultEndpoint}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(cleanKey)}`;

    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (cleanEndpoint && cleanKey) {
      headers['x-goog-api-key'] = cleanKey;
    }

    return {
      url,
      headers,
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: 'user', parts: [{ text: userPayload }] }],
        generationConfig: {
          temperature: 0.1,
          responseMimeType: 'application/json',
        },
      }),
      extractText: (data) => {
        const d = data as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        };
        return d?.candidates?.[0]?.content?.parts
          ?.map((p) => p.text || '')
          .join('\n')
          .trim();
      },
    };
  }

  if (config.protocol === 'anthropic') {
    const url = cleanEndpoint || config.defaultEndpoint;
    return {
      url,
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': cleanKey,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true',
      },
      body: JSON.stringify({
        model,
        max_tokens: 2048,
        temperature: 0.1,
        system: systemPrompt,
        messages: [{ role: 'user', content: userPayload }],
      }),
      extractText: (data) => {
        const d = data as { content?: Array<{ type?: string; text?: string }> };
        return d?.content
          ?.filter((block) => block.type === 'text' || typeof block.text === 'string')
          .map((block) => block.text || '')
          .join('\n')
          .trim();
      },
    };
  }

  // OpenAI-compatible protocol (OpenAI, OpenRouter, Groq, DeepSeek, Custom)
  let url = (cleanEndpoint || config.defaultEndpoint).replace(/\/+$/, '');
  if (url && config.id === 'custom') {
    if (url.endsWith('/v1')) {
      url = `${url}/chat/completions`;
    } else {
      try {
        const parsedUrl = new URL(url);
        if (parsedUrl.pathname === '/' || parsedUrl.pathname === '') {
          url = `${url}/v1/chat/completions`;
        }
      } catch {
        // Keep user-provided URL as-is
      }
    }
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (cleanKey) {
    headers.Authorization = `Bearer ${cleanKey}`;
  }

  const bodyObj: Record<string, unknown> = {
    model,
    temperature: 0.1,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPayload },
    ],
  };
  if (config.supportsJsonFormat) {
    bodyObj.response_format = { type: 'json_object' };
  }

  return {
    url,
    headers,
    body: JSON.stringify(bodyObj),
    extractText: (data) => {
      const d = data as {
        choices?: Array<{
          message?: { content?: string | Array<{ text?: string }> };
        }>;
      };
      const content = d?.choices?.[0]?.message?.content;
      if (typeof content === 'string') return content.trim();
      if (Array.isArray(content)) {
        return content.map((p) => p.text || '').join('\n').trim();
      }
      return undefined;
    },
  };
}

export async function requestDamageTableEdit(params: {
  instruction: string;
  provider: ApiProviderId;
  apiKey: string;
  model?: string;
  endpointUrl?: string;
  state: TableEditState;
  mode: string;
  health: number;
}): Promise<TableEditResult> {
  const { instruction, provider, apiKey, model, endpointUrl, state, mode, health } = params;
  const config = API_PROVIDERS[provider] || API_PROVIDERS.gemini;
  const cleanKey = apiKey.trim();
  const cleanEndpoint = (endpointUrl || '').trim();
  const resolvedModel = (model || '').trim() || config.defaultModel;

  if (config.id === 'custom' && !cleanEndpoint) {
    throw new Error('NO_ENDPOINT');
  }
  if (config.requiresKey && !cleanKey && !cleanEndpoint) {
    throw new Error('NO_KEY');
  }

  const userPayload = JSON.stringify({
    context: {
      mode,
      health,
      selectedRangeIndex: state.selectedRangeIndex,
      damages: state.damages,
      ranges: state.ranges,
    },
    instruction: instruction.trim(),
  });

  const req = buildProviderRequest({
    config,
    apiKey: cleanKey,
    model: resolvedModel,
    customEndpoint: cleanEndpoint,
    systemPrompt: buildSystemPrompt(),
    userPayload,
  });

  let response: Response;
  try {
    response = await fetch(req.url, {
      method: 'POST',
      headers: req.headers,
      body: req.body,
    });
  } catch (err) {
    if (err instanceof TypeError) {
      throw new Error('CORS_OR_NETWORK');
    }
    throw err;
  }

  if (!response.ok) {
    const errBody = await response.text().catch(() => '');
    throw new Error(`HTTP_${response.status}:${errBody.slice(0, 140)}`);
  }

  const data: unknown = await response.json();
  const text = req.extractText(data);

  if (!text) {
    throw new Error('EMPTY_RESPONSE');
  }

  return applyParsedTablePatch(state, text, mode);
}
