// Client-side helper for TridentAI v2.0
// All requests to Groq happen server-side (see /api/trident-chat). No API
// keys live in this file or in the browser bundle.

// ─── Server list (labels only — no secrets) ─────────────────────────────────

export interface GroqServer {
  id: string
  name: string
  maxUsers: number
}

export const GROQ_SERVERS: GroqServer[] = Array.from({ length: 10 }, (_, i) => ({
  id: `server-${i + 1}`,
  name: `Server ${i + 1}`,
  maxUsers: 15,
}))

// ─── User preferences (stored locally in the browser only) ─────────────────

let currentServerIndex = 0

export function getActiveServer(): GroqServer {
  if (typeof window !== 'undefined') {
    try {
      const saved = localStorage.getItem('trident_server_id')
      if (saved) {
        const found = GROQ_SERVERS.find(s => s.id === saved)
        if (found) return found
      }
    } catch {}
  }
  return GROQ_SERVERS[currentServerIndex % GROQ_SERVERS.length]
}

export function setActiveServer(serverId: string) {
  if (typeof window !== 'undefined') {
    if (serverId === 'auto') {
      localStorage.removeItem('trident_server_id')
    } else {
      localStorage.setItem('trident_server_id', serverId)
    }
  }
}

// A personal Groq key the user optionally supplies themselves. Stored only
// in their own browser's localStorage and sent directly to our server route
// over HTTPS on each request — never committed to source or bundled.
export function getGroqKey(): string {
  if (typeof window !== 'undefined') {
    try {
      return localStorage.getItem('trident_groq_key')?.trim() || ''
    } catch {}
  }
  return ''
}

export function setGroqKey(key: string) {
  if (typeof window !== 'undefined') {
    localStorage.setItem('trident_groq_key', key.trim())
  }
}

// ─── Chat result shape (mirrors the server route's response) ───────────────

export interface ChatResult {
  content: string
  agent: string
  tokensUsed: number
  backend: string
  serverName?: string
  testVerdict?: 'pass' | 'fix-needed' | 'skipped' | 'no-code'
  testFixesApplied?: number
  promptUpgraded?: boolean
  promptUpgradeReason?: string
  simplePath?: boolean
  tritosMode?: boolean
  model?: 'normal' | 'tritos'
  scale?: TritosScale
  // Present instead of the fields above when Groq is fully rate-limited and
  // OpenRouter is available as a backup — the UI should render a "switch
  // backend?" prompt rather than treating this as a hard error.
  needsModelSwitch?: boolean
  modelTrack?: 'normal' | 'tritos'
  failedModel?: string
  message?: string
  canSwitchToOpenRouter?: boolean
}

export type TritosScale = 'standard' | 'extended' | 'ultra'
export type NormalScale = 'draft' | 'standard' | 'extended' | 'ultra'

// Maps Normal's 4-point scale to the internal thinkingLevel number the
// backend still uses to drive Normal's tier logic.
const NORMAL_SCALE_TO_LEVEL: Record<NormalScale, number> = {
  draft: 0,
  standard: 30,
  extended: 60,
  ultra: 95, // NOTE: stays < 85's old meaning is now irrelevant — model field disambiguates
}

export async function sendChatGroq(
  message: string,
  agent: string | null,
  history: { role: string; content: string }[],
  opts: {
    model?: 'normal' | 'tritos'
    normalScale?: NormalScale
    tritosScale?: TritosScale
    forceOpenRouterSpecialist?: boolean
  } = {},
): Promise<ChatResult> {
  const activeServer = getActiveServer()
  const customKey = getGroqKey()
  const model = opts.model ?? 'normal'
  const thinkingLevel = NORMAL_SCALE_TO_LEVEL[opts.normalScale ?? 'standard']

  const res = await fetch('/api/trident-chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message,
      agent,
      history,
      thinkingLevel,
      model,
      scale: model === 'tritos' ? (opts.tritosScale ?? 'standard') : undefined,
      forceOpenRouterSpecialist: opts.forceOpenRouterSpecialist ?? false,
      serverId: localStorage.getItem('trident_server_id') ? activeServer.id : 'auto',
      customKey: customKey || undefined,
    }),
  })

  const data = await res.json()

  if (!res.ok) {
    throw new Error(data?.error || `Request failed: ${res.status}`)
  }

  if (activeServer) currentServerIndex = GROQ_SERVERS.indexOf(activeServer)

  return data as ChatResult
}

// ─── Ollama fallback (talks to the user's own local machine, not a secret) ─

export function getOllamaUrl(): string {
  if (typeof window !== 'undefined') {
    try {
      const custom = localStorage.getItem('trident_ollama_url')
      if (custom && custom.trim()) return custom.trim().replace(/\/+$/, '')
    } catch {}
  }
  return 'http://localhost:11434'
}

export function setOllamaUrl(url: string) {
  if (typeof window !== 'undefined') {
    localStorage.setItem('trident_ollama_url', url.trim().replace(/\/+$/, ''))
  }
}

export type QualityTier = 'draft' | 'standard' | 'ultracode'

function getTier(level: number): QualityTier {
  if (level >= 75) return 'ultracode'
  if (level >= 15) return 'standard'
  return 'draft'
}

interface ThinkingParams {
  temperature: number
  maxTokens: number
  topP: number
  tier: QualityTier
}

function getThinkingParams(level: number): ThinkingParams {
  const tier = getTier(level)
  if (tier === 'draft') return { temperature: 0.4, maxTokens: 4096, topP: 0.85, tier }
  if (tier === 'standard') return { temperature: 0.6, maxTokens: 6144, topP: 0.9, tier }
  return { temperature: 0.7, maxTokens: 8192, topP: 0.92, tier }
}

const AGENT_EXPERTISE: Record<string, string> = {
  ui_2d: `\nSPECIALTY: UI & 2D Design. Web UI/HUD: complete HTML with <style> and <script>. Unity: complete C#. Unreal: complete C++ with UCLASS/UPROPERTY. All files complete and runnable.`,
  '3d_graphics': `\nSPECIALTY: 3D Graphics & Shaders. GLSL: complete vertex+fragment pairs. HLSL/Unity: ShaderLab wrapper. Blender: complete .py with bpy. All files complete and runnable.`,
  game_coder: `\nSPECIALTY: Game Programming. Unity C#: all using statements, [SerializeField]. Unreal C++: all #include, UCLASS/UPROPERTY. Web games: apply all visual quality rules. All files complete and runnable.`,
  code_reviewer: `\nSPECIALTY: Code Review. 1) Bugs and logic errors 2) Performance optimizations 3) Game-specific issues 4) Engine integration 5) Quality rating /10. Fixed code must be complete files.`,
}

function buildSystemPrompt(tier: QualityTier, agentKey: string): string {
  const expertise = AGENT_EXPERTISE[agentKey] || AGENT_EXPERTISE.game_coder
  if (tier === 'draft') return `You are TridentAI in DRAFT mode. Produce working, functional code immediately.\n- Focus on correctness — the code must RUN.\n- All code must be complete and runnable. No TODOs.\n- Put the exact filename on the line BEFORE each code block: **FileName.ext**` + '\n' + expertise
  if (tier === 'standard') return `You are TridentAI in STANDARD mode. Produce polished, presentable output. Use gradients, hover/active/focus states, transitions, responsive breakpoints, and a defined color palette. Minimum 150 lines. Filename before each code block: **FileName.ext**` + '\n' + expertise
  return `You are TridentAI in ULTRACODE mode — production-grade, museum quality. Layered backgrounds, rich interactivity, ambient animation, full accessibility, minimum 300 lines. Filename before each code block: **FileName.ext**` + '\n' + expertise
}

async function callOllama(model: string, prompt: string, system?: string, thinking?: ThinkingParams): Promise<string> {
  const baseUrl = getOllamaUrl()
  const payload: Record<string, unknown> = {
    model,
    prompt,
    stream: false,
    options: {
      temperature: thinking?.temperature ?? 0.7,
      top_p: thinking?.topP ?? 0.9,
      num_predict: thinking?.maxTokens ?? 4096,
    },
  }
  if (system) payload.system = system

  const res = await fetch(`${baseUrl}/api/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })

  if (!res.ok) {
    const err = await res.text()
    throw new Error(`Ollama error: ${res.status} ${err}`)
  }

  const data = await res.json()
  return (data.response || '').trim()
}

export async function sendChatOllama(
  message: string,
  agent: string | null,
  history: { role: string; content: string }[],
  thinkingLevel: number = 0,
): Promise<ChatResult> {
  const agentKey = agent || 'game_coder'
  const thinking = getThinkingParams(thinkingLevel)
  const systemPrompt = buildSystemPrompt(thinking.tier, agentKey)

  let fullPrompt = ''
  if (history && history.length > 0) {
    const recent = history.slice(-4)
    for (const msg of recent) {
      fullPrompt += msg.role === 'user' ? `User: ${msg.content}\n\n` : `Assistant: ${msg.content}\n\n`
    }
  }
  fullPrompt += `User: ${message}`

  const content = await callOllama('qwen2.5-coder:7b', fullPrompt, systemPrompt, thinking)

  return {
    content,
    agent: agentKey,
    tokensUsed: Math.round(content.split(/\s+/).length * 1.3),
    backend: 'ollama',
  }
}
