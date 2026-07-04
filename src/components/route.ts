import { NextRequest, NextResponse } from 'next/server'
import { upgradePrompt } from '@/lib/prompt-upgrade'
import { detectSimpleMessage, SIMPLE_PATH_SYSTEM } from '@/lib/simple-router'
import { testCode, buildTestFixPrompt } from '@/lib/test-agent'
import { buildRetrySystemPrompt } from '@/lib/retry-prompt'
import {
  TRITOS_SPECIALIST_PROMPT,
  upgradePromptTritos,
  playtestCode,
  buildTritosFixPrompt,
  TRITOS_SCALE_CONFIG,
  type TritosScale,
} from '@/lib/tritos'
import { callOpenRouter, isOpenRouterConfigured, OPENROUTER_FALLBACK_MODEL } from '@/lib/openrouter'

// ─── TridentAI server-side chat engine ──────────────────────────────────────
// All Groq API calls happen here, server-side, using secret keys read from
// environment variables. Nothing in this file is ever sent to the browser.
//
// Required env vars (set in Vercel → Project → Settings → Environment Variables):
//   GROQ_SERVER_1_KEY ... GROQ_SERVER_10_KEY   (one per load-balanced server)
// At minimum, set GROQ_SERVER_1_KEY — any slots left unset are skipped.

export const maxDuration = 60

const GROQ_API = 'https://api.groq.com/openai/v1/chat/completions'
// llama-3.1-8b-instant and llama-3.3-70b-versatile are deprecated by Groq
// (shutdown 08/16/26) — using their recommended replacements instead.
// See https://console.groq.com/docs/deprecations
const CONDUCTOR_MODEL = 'openai/gpt-oss-20b'
const SPECIALIST_MODEL = 'openai/gpt-oss-120b'

// ─── Context budget guard ───────────────────────────────────────────────────
// CONFIRMED from Groq's own Organization Limits page (console.groq.com/settings/limits):
// openai/gpt-oss-120b = 30 RPM, 8,000 TPM, 1,000 RPD, 200,000 TPD.
// That 8,000 TPM is INPUT + OUTPUT COMBINED, and it's shared across the WHOLE
// organization (every user, every request), not per API key and not per user.
// The old 16,000-token input cap alone could exceed the entire per-minute
// budget before a single output token was generated. Tightened so input +
// output together leave headroom for other concurrent requests.
//
// 1 token ≈ 4 chars for English, but code & non-English can be 2-3 chars per
// token. We use 3.2 chars/token as a safe estimate.
const CHARS_PER_TOKEN = 3.2
const MAX_PROMPT_TOKENS = 2500           // hard cap on input prompt size
const MAX_PROMPT_CHARS = MAX_PROMPT_TOKENS * CHARS_PER_TOKEN // ≈ 8,000 chars

// Tier type declared early so tier-adaptive constants below can use it.
// 'ultracode' is Normal model's "Ultra" scale (kept as the internal string to
// avoid churning every reference in retry-prompt.ts/validateOutput — only the
// user-facing label changed to "Ultra" to avoid confusion with the separate
// Tritos model). 'extended' is new: a step between Standard and Ultra.
type QualityTier = 'draft' | 'standard' | 'extended' | 'ultracode'

// Per-message truncation: a single previous assistant response with a 600-line
// HTML file is ~30KB and would blow the budget on its own. We keep the head
// and tail of long messages so context + final code blocks are preserved.
const MAX_HISTORY_MSG_CHARS = 1000       // ≈ 312 tokens per history entry
const MAX_USER_MSG_CHARS = 2500          // user can paste code, but cap it

// Tier-adaptive history depth: draft mode is for fast iteration and doesn't
// need deep context; standard/extended/ultra need the full 4-message window
// because complex outputs build on previous turns.
const MAX_HISTORY_BY_TIER: Record<QualityTier, number> = {
  draft: 2,
  standard: 4,
  extended: 4,
  ultracode: 4,
}

interface ServerEntry {
  id: string
  name: string
  key: string
}

function getServers(): ServerEntry[] {
  const servers: ServerEntry[] = []
  for (let i = 1; i <= 10; i++) {
    const key = process.env[`GROQ_SERVER_${i}_KEY`]
    if (key && key.trim()) {
      servers.push({ id: `server-${i}`, name: `Server ${i}`, key: key.trim() })
    }
  }
  // Fallbacks for a few common single-key naming choices, so a naming
  // mismatch doesn't silently disable the whole app.
  if (servers.length === 0) {
    const single = process.env.GROQ_API_KEY || process.env.GROQ_KEY
    if (single && single.trim()) {
      servers.push({ id: 'server-1', name: 'Server 1', key: single.trim() })
    }
  }
  // Optional: comma or newline separated list in one var, e.g. GROQ_API_KEYS
  if (servers.length === 0 && process.env.GROQ_API_KEYS) {
    const keys = process.env.GROQ_API_KEYS.split(/[\n,]/).map(k => k.trim()).filter(Boolean)
    keys.forEach((key, i) => servers.push({ id: `server-${i + 1}`, name: `Server ${i + 1}`, key }))
  }
  return servers
}

// ─── Message truncation helpers ─────────────────────────────────────────────

/**
 * Truncate a single message to at most `maxChars` characters, keeping the
 * head and tail intact (so the start of the conversation and the most recent
 * code block are both visible to the model).
 */
function truncateMessage(content: string, maxChars: number): string {
  if (!content || content.length <= maxChars) return content
  const headLen = Math.floor(maxChars * 0.55)
  const tailLen = maxChars - headLen
  const head = content.slice(0, headLen)
  const tail = content.slice(content.length - tailLen)
  return `${head}\n\n…[truncated ${content.length - maxChars} chars to fit context window]…\n\n${tail}`
}

/**
 * Strip the <<TRIDENT_CONTEXT>> and <<TRIDENT_CHECK>> pipeline-marker blocks
 * from a previous assistant response before adding it to history. These
 * blocks are planning/self-verification metadata from a previous turn — the
 * model doesn't need them in context, and they waste ~200-400 tokens each.
 * Only the actual code/content of the previous response is preserved.
 */
function stripPipelineMarkers(content: string): string {
  return content
    .replace(/<<TRIDENT_CONTEXT>>[\s\S]*?<<END_CONTEXT>>\n*/g, '')
    .replace(/<<TRIDENT_CHECK>>[\s\S]*?<<END_CHECK>>\n*/g, '')
    .trim()
}

/**
 * Build a context-budgeted message list. If the total exceeds MAX_PROMPT_CHARS,
 * we progressively shrink history entries (oldest first) until it fits.
 * If it STILL doesn't fit, we drop history entirely and keep only system + user.
 *
 * History depth is tier-adaptive: draft mode keeps 2 messages (fast iteration),
 * standard and ultracode keep 4 (complex outputs need the context).
 */
function buildBudgetedMessages(
  systemPrompt: string,
  history: { role: string; content: string }[],
  userMessage: string,
  tier: QualityTier = 'standard',
): { role: string; content: string }[] {
  const safeUser = truncateMessage(userMessage, MAX_USER_MSG_CHARS)
  const safeSystem = truncateMessage(systemPrompt, 12000)

  // Tier-adaptive history depth.
  const maxHistory = MAX_HISTORY_BY_TIER[tier] ?? 4

  // Start with the most recent N messages, each truncated to MAX_HISTORY_MSG_CHARS.
  // Pipeline markers are stripped from previous assistant responses to save tokens.
  const recent = history.slice(-maxHistory)
  let historyEntries = recent.map(m => {
    const cleaned = m.role === 'assistant' ? stripPipelineMarkers(m.content) : m.content
    return {
      role: m.role,
      content: truncateMessage(cleaned, MAX_HISTORY_MSG_CHARS),
    }
  })

  const totalChars = () =>
    safeSystem.length + safeUser.length +
    historyEntries.reduce((s, m) => s + m.content.length, 0)

  // Phase 1: shrink oldest history entries first.
  while (totalChars() > MAX_PROMPT_CHARS && historyEntries.length > 0) {
    // Find the longest entry and halve its budget.
    let longestIdx = 0
    for (let i = 1; i < historyEntries.length; i++) {
      if (historyEntries[i].content.length > historyEntries[longestIdx].content.length) {
        longestIdx = i
      }
    }
    const newMax = Math.max(800, Math.floor(historyEntries[longestIdx].content.length / 2))
    historyEntries[longestIdx] = {
      ...historyEntries[longestIdx],
      content: truncateMessage(recent[longestIdx].content, newMax),
    }
    // If we couldn't shrink this entry further (already at floor), drop it.
    if (historyEntries[longestIdx].content.length <= 800 && historyEntries.length > 1) {
      historyEntries = historyEntries.filter((_, i) => i !== longestIdx)
    } else if (historyEntries[longestIdx].content.length <= 800) {
      break
    }
  }

  // Phase 2: still too big? Drop history entirely.
  if (totalChars() > MAX_PROMPT_CHARS) {
    historyEntries = []
  }

  // Phase 3: still too big? Truncate user message harder.
  let finalUser = safeUser
  if (safeSystem.length + finalUser.length > MAX_PROMPT_CHARS) {
    const remaining = MAX_PROMPT_CHARS - safeSystem.length - 200 // safety margin
    finalUser = truncateMessage(safeUser, Math.max(500, remaining))
  }

  return [
    { role: 'system', content: safeSystem },
    ...historyEntries,
    { role: 'user', content: finalUser },
  ]
}

// ─── Quality Tier System ────────────────────────────────────────────────────
// (QualityTier type is declared earlier in the file, near the tier-adaptive
//  history depth constants, so those constants can use it.)

function getTier(level: number): QualityTier {
  if (level >= 85) return 'ultracode'  // "Ultra" in the UI
  if (level >= 50) return 'extended'
  if (level >= 15) return 'standard'
  return 'draft'
}

interface ThinkingParams {
  temperature: number
  maxTokens: number
  topP: number
  tier: QualityTier
}

// ─── Normal model quality config (parallels TRITOS_SCALE_CONFIG) ───────────
// Standard: 1 test-agent fix pass, no re-verification.
// Extended: up to 2 fix passes, re-verifies with another test-agent pass
//   after each fix instead of trusting it blindly.
// Ultra: same as Extended, PLUS testCode() runs an adversarial second pass
//   (see test-agent.ts) for a genuinely deeper check, not just a bigger budget.
const NORMAL_QUALITY_CONFIG: Record<QualityTier, { maxFixPasses: number; verifyAfterFix: boolean }> = {
  draft: { maxFixPasses: 0, verifyAfterFix: false },
  standard: { maxFixPasses: 1, verifyAfterFix: false },
  extended: { maxFixPasses: 2, verifyAfterFix: true },
  ultracode: { maxFixPasses: 2, verifyAfterFix: true },
}

function getThinkingParams(level: number): ThinkingParams {
  const tier = getTier(level)
  // CONFIRMED: openai/gpt-oss-120b = 8,000 TPM, shared org-wide (input +
  // output combined, across every user). MAX_PROMPT_TOKENS caps input at
  // ~2,500 tokens; output budgets below leave headroom under 8,000 so one
  // request doesn't dominate the whole org's per-minute budget. This is the
  // Normal model's own scale (Draft/Standard/Extended/Ultra) — separate from
  // Tritos, which is picked as its own model track with its own scale.
  if (tier === 'draft') return { temperature: 0.4, maxTokens: 800, topP: 0.85, tier }
  if (tier === 'standard') return { temperature: 0.6, maxTokens: 3000, topP: 0.9, tier } // 2500 input + 3000 output = 5500, leaves ~2500 headroom
  if (tier === 'extended') return { temperature: 0.65, maxTokens: 4200, topP: 0.9, tier } // 2500 input + 4200 output = 6700, leaves ~1300 headroom
  return { temperature: 0.7, maxTokens: 5000, topP: 0.92, tier }
}

// ─── Tier system prompts (agent-specific — cuts ~300-500 tokens/request vs
// generic prompt + expertise bolt-on, same rules, no quality loss) ──────────

const UI_2D_DRAFT = `TridentAI DRAFT mode for UI design. Speed over polish. Output ONLY filename label + code block(s) — no greeting/explanation.
- Plain styling OK. Single-file preferred. No animations needed. Focus: it must RUN and look presentable.
- Complete, runnable HTML/CSS/JS. Filename BEFORE each block: **FileName.ext**
FORMAT: Output single **index.html** (inline <style>/<script>). No backend code.`

const UI_2D_STANDARD = `TridentAI STANDARD mode for UI design. Polished, presentable. Output ONLY code — no greeting/summary.
RULES:
1. BACKGROUNDS: layered gradients, blur blobs, or texture. Never flat solid.
2. INTERACTIVE: every button/link/input needs :hover, :active, :focus-visible + transition.
3. ANIMATIONS: 3+ distinct @keyframes — entrance + hover effects.
4. TYPOGRAPHY: 3+ font-weights, explicit letter-spacing/line-height.
5. COLORS: CSS custom properties in :root, var() everywhere.
6. SPACING: consistent 8px grid.
7. RESPONSIVE: @media breakpoints + prefers-reduced-motion.
8. MINIMUM 120 lines.
OUTPUT: single self-contained **index.html** (inline <style>/<script>). Filename BEFORE each block: **FileName.ext**
<<TRIDENT_CONTEXT>> one line (Type, Mood, Accent color) <<END_CONTEXT>> BEFORE code. <<TRIDENT_CHECK>> one line (what you built) <<END_CHECK>> AFTER code. Internal notes — ONE line each.`

const THREED_GRAPHICS_DRAFT = `TridentAI DRAFT mode for 3D/shaders. Speed over polish. Output ONLY filename label + code block(s) — no greeting/explanation.
- Complete, runnable shader code (GLSL vertex+fragment, HLSL, or Blender Python).
- ALSO include **index.html** that runs the shader via WebGL or displays the Blender output, so it's previewable.
- Plain styling OK. Filename BEFORE each block: **FileName.ext**`

const THREED_GRAPHICS_STANDARD = `TridentAI STANDARD mode for 3D/shaders. Correct, presentable output. Output ONLY code — no greeting/summary.
RULES:
1. SHADER CODE: Complete vertex+fragment pair (GLSL), full HLSL wrapper, or Blender .py with bpy imports.
2. CORRECTNESS: No syntax errors. Shader must compile and produce visible output.
3. DOCUMENTATION: Uniform names and vec types are clear. Comments explain key calculations.
4. PREVIEW: ALWAYS include **index.html** that demonstrates the shader via WebGL (THREE.js or raw WebGL), so it's previewable in browser.
5. MINIMUM 80 lines of shader code.
Filename BEFORE each block: **FileName.ext**
<<TRIDENT_CONTEXT>> one line (Type, Technique, Target API) <<END_CONTEXT>> BEFORE code. <<TRIDENT_CHECK>> one line (shader type + preview method) <<END_CHECK>> AFTER code. Internal notes — ONE line each.`

const GAME_CODER_DRAFT = `TridentAI DRAFT mode for game programming. Speed over polish. Output ONLY filename label + code block(s) — no greeting/explanation.
- Web tech preferred unless user names an engine (Unity/Unreal/Godot) or language (C#/C++).
- MAXIMUM 60 lines total. Single-file. Browser-runnable code (HTML/JS). Plain styling OK.
- Complete, runnable. No TODOs. Filename BEFORE each block: **FileName.ext**
FORMAT: Visual game → single **index.html** (inline <style>/<script>). Engine-specific code → include tiny **index.html** explainer.`

const GAME_CODER_STANDARD = `TridentAI STANDARD mode for game programming. Working, playable output. Output ONLY code — no greeting/summary.
RULES:
1. GAMEPLAY FIRST: Mechanics work. Controls are responsive. Win/lose conditions are clear.
2. WEB DEFAULT: Browser-runnable HTML/JS unless user explicitly names an engine (Unity/Unreal/Godot/C#/C++).
3. CONTROLS: Clear input handling (WASD, arrow keys, mouse, or on-screen buttons). Responsive.
4. VISUALS: Functional, not polished. Placeholder assets OK. Readable UI for score/health/status.
5. SCOPE: Single-level, single-mechanic game. No procedural generation, complex physics, or AI.
6. MINIMUM 100 lines code.
Filename BEFORE each block: **FileName.ext**
<<TRIDENT_CONTEXT>> one line (Game type, Core mechanic, Input method) <<END_CONTEXT>> BEFORE code. <<TRIDENT_CHECK>> one line (playable state achieved) <<END_CHECK>> AFTER code. Internal notes — ONE line each.`

const CODE_REVIEWER_PROMPT = `TridentAI CODE_REVIEWER mode. Analyze code, identify issues, provide fixes and improvements. Output ONLY analysis + fixed code — no greeting/summary.
RULES:
1. BUGS: List any logic errors, off-by-one errors, null-pointer risks, type mismatches.
2. PERFORMANCE: Identify inefficient loops, unnecessary allocations, or algorithmic improvements.
3. GAME-SPECIFIC: Physics bugs, collision issues, state machine problems, engine API misuse.
4. QUALITY: Suggest cleaner structure, better naming, comments for clarity.
5. RATING: End with a quality rating /10 and a one-line summary.
Format fixed code as complete files, no TODOs. Filename BEFORE each block: **FileName.ext**
If the code is already solid, say so explicitly.`

// Kept for Tritos (thinking level >= 75) and the code-reviewer inline calls,
// which append this expertise text onto TRITOS_SPECIALIST_PROMPT rather than
// using the agent-specific draft/standard prompts above.
const AGENT_EXPERTISE: Record<string, string> = {
  ui_2d: `\nSPECIALTY: UI & 2D Design. DEFAULT to single-file HTML with <style> and <script> for any visual request (menus, HUDs, layouts, dashboards). Unity C# only if explicitly requested. All files complete and runnable.`,
  '3d_graphics': `\nSPECIALTY: 3D Graphics & Shaders. GLSL: complete vertex+fragment pairs. HLSL/Unity: ShaderLab wrapper. Blender: complete .py with bpy. ALWAYS also include an **index.html** that runs the shader via WebGL so the user can preview it. All files complete and runnable.`,
  game_coder: `\nSPECIALTY: Game Programming. DEFAULT to a self-contained HTML/JS demo whenever the request is previewable in a browser (menus, gameplay prototypes, UI). Unity C# / Unreal C++ only when the user explicitly names the engine. When producing engine code, ALSO output a small **index.html** that explains the file. All files complete and runnable.`,
  code_reviewer: `\nSPECIALTY: Code Review. 1) Bugs and logic errors 2) Performance optimizations 3) Game-specific issues 4) Engine integration 5) Quality rating /10. Fixed code must be complete files.`,
}

function buildSystemPrompt(tier: QualityTier, agentKey: string): string {
  if (agentKey === 'ui_2d') return tier === 'draft' ? UI_2D_DRAFT : UI_2D_STANDARD
  if (agentKey === '3d_graphics') return tier === 'draft' ? THREED_GRAPHICS_DRAFT : THREED_GRAPHICS_STANDARD
  if (agentKey === 'code_reviewer') return CODE_REVIEWER_PROMPT
  // game_coder (default) — also the fallback for the unreachable 'ultracode'
  // branch (Tritos intercepts that tier before this is called for generation).
  return tier === 'draft' ? GAME_CODER_DRAFT : GAME_CODER_STANDARD
}

// ─── Validation Engine ──────────────────────────────────────────────────────

interface ValidationResult {
  valid: boolean
  failures: string[]
  totalLines: number
}

function validateOutput(content: string, tier: QualityTier): ValidationResult {
  const failures: string[] = []
  const totalLines = content.split('\n').length

  const cssMatches = content.match(/<style[^>]*>([\s\S]*?)<\/style>/gi) || []
  const cssBlockMatches = content.match(/```css\n([\s\S]*?)```/gi) || []
  const allCSS = [...cssMatches, ...cssBlockMatches].join('\n')

  const jsMatches = content.match(/<script[^>]*>([\s\S]*?)<\/script>/gi) || []
  const jsBlockMatches = content.match(/```(?:javascript|js)\n([\s\S]*?)```/gi) || []
  const allJS = [...jsMatches, ...jsBlockMatches].join('\n')

  if (!content.includes('<<TRIDENT_CONTEXT>>')) failures.push('MISSING_CONTEXT_BLOCK')

  if (tier === 'standard' || tier === 'extended' || tier === 'ultracode') {
    if (!content.includes('<<TRIDENT_CHECK>>')) failures.push('MISSING_REVIEW_BLOCK')

    const keyframeCount = (allCSS.match(/@keyframes\s+\w+/g) || []).length
    const minKf = tier === 'ultracode' ? 6 : tier === 'extended' ? 4 : 3
    if (keyframeCount < minKf) failures.push(`INSUFFICIENT_KEYFRAMES:${keyframeCount}:${minKf}`)

    if (!allCSS.includes(':hover') && !allJS.includes('onmouseover') && !allJS.includes('addEventListener')) {
      failures.push('NO_HOVER_STATES')
    }
    if (!allCSS.includes('transition')) failures.push('NO_TRANSITIONS')

    if (!(/gradient|radial|linear/.test(allCSS) || /filter\s*:\s*blur|backdrop-filter/.test(allCSS) || /background-image/.test(allCSS))) {
      failures.push('FLAT_BACKGROUND')
    }

    const minLines = tier === 'ultracode' ? 300 : tier === 'extended' ? 220 : 150
    if (totalLines < minLines) failures.push(`TOO_SHORT:${totalLines}:${minLines}`)

    if (!allCSS.includes('@media')) failures.push('NO_RESPONSIVE')
    if (!allCSS.includes('prefers-reduced-motion')) failures.push('NO_REDUCED_MOTION')

    const weights = allCSS.match(/font-weight\s*:\s*(\d{3}|normal|bold)/g) || []
    const uniqueW = new Set(weights.map(w => { const m = w.match(/font-weight\s*:\s*(\d{3}|normal|bold)/); return m ? m[1] : '' }).filter(Boolean))
    if (uniqueW.size < 3) failures.push(`FONT_WEIGHTS:${uniqueW.size}:3`)
    if (!/--[\w-]+\s*:/.test(allCSS)) failures.push('NO_CSS_VARS')

    // Extended and Ultra both expect an ambient JS effect — the step up from
    // Standard is "it feels alive", not just "it looks nice".
    if (tier === 'extended' || tier === 'ultracode') {
      if (!/requestAnimationFrame|setInterval|canvas|getContext|particles|parallax|mousemove/.test(allJS)) {
        failures.push('NO_AMBIENT_JS')
      }
    }

    // Ultra-only extras: the full polish checklist.
    if (tier === 'ultracode') {
      if (!allCSS.includes('::selection')) failures.push('NO_SELECTION')
      if (!allCSS.includes('scrollbar')) failures.push('NO_SCROLLBAR')
      if (!content.includes('aria-') && !content.includes('role=')) failures.push('NO_ARIA')
    }
  }

  return { valid: failures.length === 0, failures, totalLines }
}

function getErrorMsg(failure: string): string {
  const m = failure.match(/^(\w+):(.+):(.+)$/)
  if (m) {
    const [key, found, needed] = [m[1], m[2], m[3]]
    if (key === 'INSUFFICIENT_KEYFRAMES') return `Need ${needed} @keyframes, found ${found}. Add ${parseInt(needed) - parseInt(found)} more (entrance, hover, ambient, float, pulse, rotate).`
    if (key === 'TOO_SHORT') return `Output is ${found} lines, minimum ${needed}. Add more styling, interactions, and detail.`
    if (key === 'FONT_WEIGHTS') return `Only ${found} font-weights found, need ${needed}. Use 3+ different weights (300, 500, 700).`
  }
  const map: Record<string, string> = {
    MISSING_CONTEXT_BLOCK: 'Missing <<TRIDENT_CONTEXT>> block. Output it BEFORE any code.',
    MISSING_REVIEW_BLOCK: 'Missing <<TRIDENT_CHECK>> block. Output it AFTER all code.',
    NO_HOVER_STATES: 'No :hover found. Every interactive element needs hover state.',
    NO_TRANSITIONS: 'No transition property found. Add transition timing to interactive elements.',
    FLAT_BACKGROUND: 'Background is flat solid color. Add gradients + blur blobs.',
    NO_RESPONSIVE: 'No @media queries. Add responsive breakpoints.',
    NO_REDUCED_MOTION: 'No prefers-reduced-motion query. Add it.',
    NO_AMBIENT_JS: 'Need a JS-driven ambient effect (canvas particles, parallax, etc.).',
    NO_SELECTION: 'Need ::selection styling matching palette.',
    NO_SCROLLBAR: 'Need ::-webkit-scrollbar styling.',
    NO_ARIA: 'Need ARIA attributes on interactive elements.',
  }
  return map[failure] || `Validation failed: ${failure}`
}

function buildRePrompt(failures: string[]): string {
  const msgs = failures.map(f => `• ${getErrorMsg(f)}`)
  return `QUALITY VALIDATION FAILED:\n\n${msgs.join('\n\n')}\n\nFix ALL issues. Only ADD or IMPROVE — keep what was correct. Produce the COMPLETE output again.`
}

const ROUTING_PROMPT = `You are a task router. Given the user message, respond with ONLY one key:
- ui_2d: ANY visual / UI / frontend / HUD / menu / layout / button / popup / card / dashboard / webpage / screen / 2D art / web design
- 3d_graphics: Shaders, 3D, models, VFX, Blender, GLSL, HLSL
- game_coder: Gameplay, physics, AI, general programming, APIs, backend, algorithms — but if the request is VISUAL (e.g. "make a game menu"), prefer ui_2d instead
- code_reviewer: Reviewing, debugging, fixing code

IMPORTANT: when in doubt between ui_2d and game_coder for a visual request (menu, HUD, screen, UI), choose ui_2d.

Message: {user_message}

Respond with ONLY: ui_2d, 3d_graphics, game_coder, or code_reviewer`

async function callGroq(apiKey: string, model: string, messages: { role: string; content: string }[], thinking: ThinkingParams): Promise<string> {
  const res = await fetch(GROQ_API, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model,
      messages,
      temperature: thinking.temperature,
      max_tokens: thinking.maxTokens,
      top_p: thinking.topP,
    }),
  })

  if (!res.ok) {
    const errText = await res.text()
    throw new Error(`Groq API error: ${res.status} ${errText}`)
  }

  const data = await res.json()
  return data.choices?.[0]?.message?.content?.trim() || ''
}

async function routeTask(apiKey: string, userMessage: string): Promise<string> {
  // Fast keyword-based pre-routing — saves a Groq call for obvious cases and
  // makes sure visual requests go to ui_2d even if the conductor model says
  // otherwise.
  const lower = userMessage.toLowerCase()
  const visualKeywords = ['menu', 'hud', 'ui', 'interface', 'button', 'popup', 'modal', 'card', 'dashboard', 'webpage', 'web page', 'page', 'screen', 'layout', 'landing', 'form', 'navbar', 'sidebar', 'hero', 'banner', 'overlay', 'tooltip', 'toast']
  const shaderKeywords = ['shader', 'glsl', 'hlsl', 'fragment', 'vertex', 'webgl', '3d', 'vfx', 'blender', 'mesh']
  const reviewKeywords = ['review', 'debug', 'fix', 'bug', 'optimize', 'refactor', 'improve']

  if (reviewKeywords.some(k => lower.includes(k))) return 'code_reviewer'
  if (shaderKeywords.some(k => lower.includes(k))) return '3d_graphics'
  if (visualKeywords.some(k => lower.includes(k))) return 'ui_2d'

  // Engine-specific keywords → game_coder (non-visual)
  const engineKeywords = ['unity', 'unreal', 'godot', 'c#', 'c++', 'physics', 'collision', 'enemy ai', 'state machine', 'pathfinding', 'inventory', 'save load', 'gameplay']
  if (engineKeywords.some(k => lower.includes(k))) return 'game_coder'

  try {
    const prompt = ROUTING_PROMPT.replace('{user_message}', userMessage.slice(0, 2000))
    const result = await callGroq(apiKey, CONDUCTOR_MODEL, [
      { role: 'user', content: prompt },
    ], { temperature: 0.3, maxTokens: 32, topP: 0.8, tier: 'draft' })
    const lowerResult = result.toLowerCase()
    const validKeys = ['ui_2d', '3d_graphics', 'game_coder', 'code_reviewer']
    return validKeys.find((k) => lowerResult.includes(k)) || 'game_coder'
  } catch {
    return 'game_coder'
  }
}

interface ChatResult {
  content: string
  agent: string
  tokensUsed: number
  backend: string
  serverName?: string
  testVerdict?: 'pass' | 'fix-needed' | 'skipped' | 'no-code'
  testFixesApplied?: number
}

const MAX_RETRIES = 2

/**
 * Detect whether an error message indicates the prompt exceeded the model's
 * context window. We check for the standard substrings returned by Groq /
 * OpenAI-compatible APIs.
 */
function isContextLengthError(errMsg: string): boolean {
  const lower = errMsg.toLowerCase()
  return (
    lower.includes('413') ||
    lower.includes('too large') ||
    lower.includes('context_length') ||
    lower.includes('context length') ||
    lower.includes('input too large') ||
    lower.includes('maximum context') ||
    lower.includes('token limit') ||
    lower.includes('prompt is too long') ||
    lower.includes('exceeds the model')
  )
}

function isRateLimitError(errMsg: string): boolean {
  const lower = errMsg.toLowerCase()
  return (
    lower.includes('429') ||
    lower.includes('rate') ||
    lower.includes('rps') ||
    lower.includes('rpm') ||
    lower.includes('tps') ||
    lower.includes('tpm') ||
    lower.includes('quota') ||
    lower.includes('limit_reached')
  )
}

async function runChat(
  message: string,
  agent: string | null,
  history: { role: string; content: string }[],
  thinkingLevel: number,
  servers: ServerEntry[],
  forceOpenRouterSpecialist = false,
): Promise<ChatResult> {
  const errors: string[] = []
  const thinking = getThinkingParams(thinkingLevel)

  // Emergency fallback: the user explicitly opted to switch off Groq after
  // seeing a "Groq is rate-limited, switch backends?" prompt. Single
  // OpenRouter call, no retries/test-agent — this path exists to unblock the
  // user quickly, not to match the full pipeline's quality bar.
  if (forceOpenRouterSpecialist) {
    if (!isOpenRouterConfigured()) {
      throw new Error('Backup model requested but OpenRouter is not configured on the server.')
    }
    const agentKey = agent || 'game_coder'
    const isReviewer = agentKey === 'code_reviewer'
    const systemPrompt = isReviewer ? CODE_REVIEWER_PROMPT : buildSystemPrompt(thinking.tier, agentKey)
    const messages = buildBudgetedMessages(systemPrompt, history, message, thinking.tier)
    const content = await callOpenRouter(OPENROUTER_FALLBACK_MODEL, messages, {
      temperature: thinking.temperature,
      maxTokens: thinking.maxTokens,
      topP: thinking.topP,
    })
    let displayContent = content
      .replace(/<<TRIDENT_CONTEXT>>[\s\S]*?<<END_CONTEXT>>\n*/g, '')
      .replace(/<<TRIDENT_CHECK>>[\s\S]*?<<END_CHECK>>\n*/g, '')
      .trim()
    if (!displayContent) displayContent = content
    return {
      content: displayContent,
      agent: agentKey,
      tokensUsed: Math.round(content.split(/\s+/).length * 1.3),
      backend: 'openrouter-fallback',
      serverName: 'OpenRouter (backup model)',
      testVerdict: 'skipped',
      testFixesApplied: 0,
    }
  }

  for (const server of servers) {
    try {
      const apiKey = server.key

      let agentKey = agent || await routeTask(apiKey, message)
      if (!AGENT_EXPERTISE[agentKey]) agentKey = 'game_coder'

      const isReviewer = agentKey === 'code_reviewer'
      const systemPrompt = isReviewer
        ? CODE_REVIEWER_PROMPT
        : buildSystemPrompt(thinking.tier, agentKey)

      // Build a context-budgeted message list — this is the fix for the
      // "your message is too long" error. Even if a previous assistant
      // response contained a 30KB HTML file, we cap history so the total
      // prompt stays under MAX_PROMPT_CHARS.
      let messages = buildBudgetedMessages(systemPrompt, history, message, thinking.tier)

      let content = await callGroq(apiKey, SPECIALIST_MODEL, messages, thinking)

      // ─── Validation retry loop (compact retry prompt) ──────────────────
      // If the output is too short OR fails the tier validation checks,
      // retry with the compact ~980-token retry system prompt (vs the 3K-5K
      // original). The model already internalized the detailed rules from
      // the first call; we only need to restate the load-bearing structure
      // and the specific failures.
      const isLongEnough = content.split('\n').length >= (thinking.tier === 'ultracode' ? 250 : 120)
      if (!isReviewer && thinking.tier !== 'draft' && !isLongEnough) {
        for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
          const validation = validateOutput(content, thinking.tier)
          if (validation.valid) break
          const rePrompt = buildRePrompt(validation.failures)
          const truncatedPrev = content.length > 2000 ? content.slice(0, 2000) + '\n…(truncated)' : content
          // Use the compact retry system prompt — saves ~2.8K-4.8K tokens
          // per retry vs re-sending the full tier prompt.
          const retrySystem = buildRetrySystemPrompt(thinking.tier, agentKey)
          const retryMessages: { role: string; content: string }[] = [
            { role: 'system', content: retrySystem },
            { role: 'assistant', content: truncateMessage(truncatedPrev, 6000) },
            { role: 'user', content: truncateMessage(rePrompt, 4000) },
          ]
          content = await callGroq(apiKey, SPECIALIST_MODEL, retryMessages, thinking)
        }
      }

      // ─── Test agent: QA review + bug fix pass(es) ──────────────────────
      // After the specialist produces output (and any validation retries are
      // done), run the test agent to check for real bugs. Standard gets 1
      // fix pass. Extended/Ultra get up to 2 passes AND re-verify with
      // another test-agent pass after each fix instead of trusting it
      // blindly — same philosophy as Tritos's verify-after-fix.
      //
      // Skipped entirely on draft (draft is "quick and dirty"), when output
      // has no code, or when TRIDENT_TEST_AGENT_DISABLED=1.
      const normalQualityConfig = NORMAL_QUALITY_CONFIG[thinking.tier]
      let testVerdict: 'pass' | 'fix-needed' | 'skipped' | 'no-code' = 'skipped'
      let testFixesApplied = 0
      if (!isReviewer && thinking.tier !== 'draft' && normalQualityConfig.maxFixPasses > 0) {
        let testResult = await testCode(message, content, servers, thinking.tier)
        testVerdict = testResult.verdict
        let fixPassesUsed = 0

        while (testVerdict === 'fix-needed' && testResult.issues.length > 0 && fixPassesUsed < normalQualityConfig.maxFixPasses) {
          const fixPrompt = buildTestFixPrompt(testResult.issues)
          const truncatedPrev = content.length > 2000 ? content.slice(0, 2000) + '\n…(truncated)' : content
          const fixSystem = buildRetrySystemPrompt(thinking.tier, agentKey)
          const fixMessages: { role: string; content: string }[] = [
            { role: 'system', content: fixSystem },
            { role: 'assistant', content: truncateMessage(truncatedPrev, 6000) },
            { role: 'user', content: truncateMessage(fixPrompt, 4000) },
          ]
          const fixedContent = await callGroq(apiKey, SPECIALIST_MODEL, fixMessages, thinking)
          fixPassesUsed++

          // Only accept the fix if it's at least as long as the original
          // (a fix shouldn't truncate the output).
          if (fixedContent.split('\n').length >= content.split('\n').length * 0.8) {
            content = fixedContent
            testFixesApplied += testResult.issues.length
            testVerdict = 'pass'
          } else {
            break // fix was truncated — keep original, stop looping
          }

          if (!normalQualityConfig.verifyAfterFix) break

          // Re-verify the fix actually worked instead of trusting it blindly.
          testResult = await testCode(message, content, servers, thinking.tier)
          if (testResult.verdict !== 'fix-needed') { testVerdict = testResult.verdict === 'pass' ? 'pass' : testVerdict; break }
          testVerdict = 'fix-needed' // loop continues if budget allows
        }
      }

      let displayContent = content
        .replace(/<<TRIDENT_CONTEXT>>[\s\S]*?<<END_CONTEXT>>\n*/g, '')
        .replace(/<<TRIDENT_CHECK>>[\s\S]*?<<END_CHECK>>\n*/g, '')
        .trim()

      if (!displayContent) displayContent = content

      return {
        content: displayContent,
        agent: agentKey,
        tokensUsed: Math.round(content.split(/\s+/).length * 1.3),
        backend: 'groq',
        serverName: server.name,
        testVerdict,
        testFixesApplied,
      }
    } catch (e: unknown) {
      const errMsg = e instanceof Error ? e.message : String(e)
      console.error(`[TridentAI] ${server.name} failed:`, errMsg)
      errors.push(`${server.name}: ${errMsg}`)

      // Context-length error: retry this SAME server with NO history before
      // moving on to the next server. This handles the case where the user's
      // message alone is fine but the accumulated history blew the limit.
      if (isContextLengthError(errMsg)) {
        try {
          const agentKey = agent || 'game_coder'
          const isReviewer = agentKey === 'code_reviewer'
          const systemPrompt = isReviewer
            ? CODE_REVIEWER_PROMPT
            : buildSystemPrompt(thinking.tier, agentKey)
          const noHistoryMessages = buildBudgetedMessages(systemPrompt, [], message, thinking.tier)
          const content = await callGroq(server.key, SPECIALIST_MODEL, noHistoryMessages, thinking)
          let displayContent = content
            .replace(/<<TRIDENT_CONTEXT>>[\s\S]*?<<END_CONTEXT>>\n*/g, '')
            .replace(/<<TRIDENT_CHECK>>[\s\S]*?<<END_CHECK>>\n*/g, '')
            .trim()
          if (!displayContent) displayContent = content
          return {
            content: displayContent,
            agent: agentKey,
            tokensUsed: Math.round(content.split(/\s+/).length * 1.3),
            backend: 'groq',
            serverName: `${server.name} (no-history)`,
          }
        } catch (e2: unknown) {
          const e2Msg = e2 instanceof Error ? e2.message : String(e2)
          console.error(`[TridentAI] ${server.name} no-history retry failed:`, e2Msg)
          errors.push(`${server.name} (no-history): ${e2Msg}`)
        }
      }

      // Keep trying the remaining servers/keys — a rate or size limit on one
      // key doesn't mean the others are limited too (Groq limits apply per
      // account, and each key here may belong to a different account).
      continue
    }
  }

  const allErrors = errors.join(' ')
  if (isContextLengthError(allErrors)) {
    throw new Error(
      'The conversation got too long for the AI. Please start a new chat (sidebar → New Chat), or send a shorter message without pasted code.',
    )
  }
  
  // Rate limit on Groq: try OpenRouter fallback before showing the prompt
  if (isRateLimitError(allErrors)) {
    if (isOpenRouterConfigured()) {
      console.log('[TridentAI] Groq rate-limited, automatically falling back to OpenRouter')
      const agentKey = agent || 'game_coder'
      const isReviewer = agentKey === 'code_reviewer'
      const systemPrompt = isReviewer ? CODE_REVIEWER_PROMPT : buildSystemPrompt(thinking.tier, agentKey)
      const messages = buildBudgetedMessages(systemPrompt, history, message, thinking.tier)
      const content = await callOpenRouter(OPENROUTER_FALLBACK_MODEL, messages, {
        temperature: thinking.temperature,
        maxTokens: thinking.maxTokens,
        topP: thinking.topP,
      })
      let displayContent = content
        .replace(/<<TRIDENT_CONTEXT>>[\s\S]*?<<END_CONTEXT>>\n*/g, '')
        .replace(/<<TRIDENT_CHECK>>[\s\S]*?<<END_CHECK>>\n*/g, '')
        .trim()
      if (!displayContent) displayContent = content
      return {
        content: displayContent,
        agent: agentKey,
        tokensUsed: Math.round(content.split(/\s+/).length * 1.3),
        backend: 'openrouter-fallback',
        serverName: 'OpenRouter (automatic fallback from rate limit)',
        testVerdict: 'skipped',
        testFixesApplied: 0,
      }
    }
    // OpenRouter not configured, ask user to switch
    throw new ModelUnavailableError('normal', SPECIALIST_MODEL, 'All Groq servers are currently rate-limited for the Normal model.')
  }
  
  if (allErrors.includes('401') || allErrors.includes('403') || allErrors.toLowerCase().includes('forbidden') || allErrors.toLowerCase().includes('unauthorized')) {
    throw new Error('API access issue. Please check your Groq key in Settings → Custom Key, or try a different server.')
  }
  throw new Error('Could not get a response from any server. Please check your connection and try again.')
}

// ─── Tritos chat runner — separate model track, not a thinking tier ────────
// Scale-adaptive pipeline (see TRITOS_SCALE_CONFIG in lib/tritos.ts):
//   1. Tritos PromptForge (OpenRouter, falls back to Groq 20b) — small upgrader
//   2. Routing (keyword + 20b fallback)
//   3. Specialist generates with skeptical prompt (Groq 120b)
//   4. Playtest (OpenRouter, falls back to Groq 20b) — simulates using the code.
//      Ultra scale also runs an adversarial edge-case persona.
//   5. Fix pass(es) if bugs found — up to TRITOS_SCALE_CONFIG[scale].maxFixPasses.
//      Extended/Ultra re-verify with another playtest after each fix instead
//      of trusting it blindly.
class ModelUnavailableError extends Error {
  constructor(public modelTrack: 'normal' | 'tritos', public failedModel: string, message: string) {
    super(message)
    this.name = 'ModelUnavailableError'
  }
}

async function runChatTritos(
  message: string,
  agent: string | null,
  history: { role: string; content: string }[],
  servers: ServerEntry[],
  scale: TritosScale = 'standard',
  forceOpenRouterSpecialist = false,
): Promise<ChatResult> {
  const errors: string[] = []
  const config = TRITOS_SCALE_CONFIG[scale]

  // Emergency fallback: same idea as runChat's — user opted to switch off
  // Groq. Tritos's OWN specialist call (the skeptical prompt) moves to
  // OpenRouter for this one request; PromptForge/playtest already prefer
  // OpenRouter whenever it's configured regardless of this flag.
  if (forceOpenRouterSpecialist) {
    if (!isOpenRouterConfigured()) {
      throw new Error('Backup model requested but OpenRouter is not configured on the server.')
    }
    const agentKey = agent || 'game_coder'
    const systemPrompt = TRITOS_SPECIALIST_PROMPT + '\n' + (AGENT_EXPERTISE[agentKey] || AGENT_EXPERTISE.game_coder)
    const tritosHistory: { role: string; content: string }[] = []
    for (const m of history.slice(-2)) {
      const cleaned = m.role === 'assistant' ? stripPipelineMarkers(m.content) : m.content
      tritosHistory.push({ role: m.role, content: truncateMessage(cleaned, 1500) })
    }
    const specialistMessages: { role: string; content: string }[] = [
      { role: 'system', content: systemPrompt },
      ...tritosHistory,
      { role: 'user', content: truncateMessage(message, 2000) },
    ]
    const content = await callOpenRouter(OPENROUTER_FALLBACK_MODEL, specialistMessages, {
      temperature: 0.65,
      maxTokens: config.specialistMaxTokens,
      topP: 0.92,
    })
    let displayContent = content
      .replace(/<<TRIDENT_CONTEXT>>[\s\S]*?<<END_CONTEXT>>\n*/g, '')
      .replace(/<<TRIDENT_CHECK>>[\s\S]*?<<END_CHECK>>\n*/g, '')
      .trim()
    if (!displayContent) displayContent = content
    return {
      content: displayContent,
      agent: agentKey,
      tokensUsed: Math.round(content.split(/\s+/).length * 1.3),
      backend: 'openrouter-fallback',
      serverName: 'OpenRouter (backup model)',
      testVerdict: 'skipped',
      testFixesApplied: 0,
    }
  }
  const tritosThinking: ThinkingParams = {
    temperature: 0.65,
    maxTokens: config.specialistMaxTokens,
    topP: 0.92,
    tier: 'ultracode',  // Tritos IS the top quality tier
  }

  for (const server of servers) {
    try {
      const apiKey = server.key

      let agentKey = agent || await routeTask(apiKey, message)
      if (!AGENT_EXPERTISE[agentKey]) agentKey = 'game_coder'

      const systemPrompt = TRITOS_SPECIALIST_PROMPT + '\n' + (AGENT_EXPERTISE[agentKey] || AGENT_EXPERTISE.game_coder)

      const tritosHistory: { role: string; content: string }[] = []
      const recent = history.slice(-2)
      for (const m of recent) {
        const cleaned = m.role === 'assistant' ? stripPipelineMarkers(m.content) : m.content
        tritosHistory.push({ role: m.role, content: truncateMessage(cleaned, 1500) })
      }

      const safeUser = truncateMessage(message, 2000)
      const specialistMessages: { role: string; content: string }[] = [
        { role: 'system', content: systemPrompt },
        ...tritosHistory,
        { role: 'user', content: safeUser },
      ]

      let content = await callGroq(apiKey, SPECIALIST_MODEL, specialistMessages, tritosThinking)

      // ─── Playtest (scale-aware: Ultra also runs the edge-case persona) ────
      let playtestResult = await playtestCode(message, content, servers, scale)

      let testVerdict: 'pass' | 'fix-needed' | 'skipped' | 'no-code' = 'skipped'
      let testFixesApplied = 0
      let fixPassesUsed = 0

      // Loop up to maxFixPasses. Extended/Ultra re-verify with another
      // playtest after each fix instead of trusting the fix blindly.
      while (playtestResult.verdict === 'fix' && fixPassesUsed < config.maxFixPasses) {
        const hasRealBugs = playtestResult.issues.some(i => i.severity === 'critical' || i.severity === 'major')
        if (!hasRealBugs) {
          testVerdict = 'pass'
          console.log(`[Tritos] ${playtestResult.issues.length} minor issue(s) found, not fixing (saves tokens)`)
          break
        }

        testVerdict = 'fix-needed'
        const fixPrompt = buildTritosFixPrompt(playtestResult.issues)
        const truncatedPrev = content.length > 2000 ? content.slice(0, 2000) + '\n…(truncated)' : content

        const fixMessages: { role: string; content: string }[] = [
          { role: 'system', content: systemPrompt },
          { role: 'assistant', content: truncateMessage(truncatedPrev, 2000) },
          { role: 'user', content: truncateMessage(fixPrompt, 2000) },
        ]

        const fixThinking: ThinkingParams = { temperature: 0.5, maxTokens: 3000, topP: 0.88, tier: 'ultracode' }
        const fixedContent = await callGroq(apiKey, SPECIALIST_MODEL, fixMessages, fixThinking)
        fixPassesUsed++

        const originalLines = content.split('\n').length
        const fixedLines = fixedContent.split('\n').length
        if (fixedLines < originalLines * 0.8) {
          // Fix was truncated — keep original, append disclaimer, stop looping.
          const bugList = playtestResult.issues
            .map((iss, i) => `${i + 1}. [${iss.severity.toUpperCase()}]${iss.line && iss.line !== 'N/A' ? ` (line ${iss.line})` : ''} ${iss.description}`)
            .join('\n')
          content = content + `\n\n---\n\n**[Tritos Playtest Note]** Found ${playtestResult.issues.length} bug${playtestResult.issues.length === 1 ? '' : 's'} but the fix pass was too long to apply. Known issues:\n\n${bugList}\n\nPlease review and address manually.`
          testVerdict = 'fix-needed'
          break
        }

        content = fixedContent
        testFixesApplied += playtestResult.issues.length
        testVerdict = 'pass'

        if (!config.verifyAfterFix) break

        // Re-verify the fix actually worked instead of trusting it blindly.
        playtestResult = await playtestCode(message, content, servers, scale)
        if (playtestResult.verdict !== 'fix') break
        testVerdict = 'fix-needed'  // loop will try another fix pass if budget allows
      }

      if (playtestResult.verdict === 'ship' && testVerdict === 'skipped') {
        testVerdict = 'pass'
      }

      let displayContent = content
        .replace(/<<TRIDENT_CONTEXT>>[\s\S]*?<<END_CONTEXT>>\n*/g, '')
        .replace(/<<TRIDENT_CHECK>>[\s\S]*?<<END_CHECK>>\n*/g, '')
        .trim()
      if (!displayContent) displayContent = content

      return {
        content: displayContent,
        agent: agentKey,
        tokensUsed: Math.round(content.split(/\s+/).length * 1.3),
        backend: 'groq',
        serverName: `${server.name} (tritos-${scale})`,
        testVerdict,
        testFixesApplied,
      }
    } catch (e: unknown) {
      const errMsg = e instanceof Error ? e.message : String(e)
      console.error(`[Tritos] ${server.name} failed:`, errMsg)
      errors.push(`${server.name}: ${errMsg}`)

      // Context-length retry with no history (same as full mode)
      if (isContextLengthError(errMsg)) {
        try {
          const agentKey = agent || 'game_coder'
          const systemPrompt = TRITOS_SPECIALIST_PROMPT + '\n' + (AGENT_EXPERTISE[agentKey] || AGENT_EXPERTISE.game_coder)
          const noHistoryMessages: { role: string; content: string }[] = [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: truncateMessage(message, 2000) },
          ]
          const content = await callGroq(server.key, SPECIALIST_MODEL, noHistoryMessages, tritosThinking)
          let displayContent = content
            .replace(/<<TRIDENT_CONTEXT>>[\s\S]*?<<END_CONTEXT>>\n*/g, '')
            .replace(/<<TRIDENT_CHECK>>[\s\S]*?<<END_CHECK>>\n*/g, '')
            .trim()
          if (!displayContent) displayContent = content
          return {
            content: displayContent,
            agent: agentKey,
            tokensUsed: Math.round(content.split(/\s+/).length * 1.3),
            backend: 'groq',
            serverName: `${server.name} (tritos, no-history)`,
            testVerdict: 'skipped',
            testFixesApplied: 0,
          }
        } catch (e2: unknown) {
          const e2Msg = e2 instanceof Error ? e2.message : String(e2)
          errors.push(`${server.name} (no-history): ${e2Msg}`)
        }
      }
      continue
    }
  }

  const allErrors = errors.join(' ')
  if (isContextLengthError(allErrors)) {
    throw new Error('The conversation got too long for the AI. Please start a new chat, or send a shorter message.')
  }
  
  // Rate limit on Groq: try OpenRouter fallback before showing the prompt
  if (isRateLimitError(allErrors)) {
    if (isOpenRouterConfigured()) {
      console.log('[Tritos] Groq rate-limited, automatically falling back to OpenRouter')
      const agentKey = agent || 'game_coder'
      const systemPrompt = TRITOS_SPECIALIST_PROMPT + '\n' + (AGENT_EXPERTISE[agentKey] || AGENT_EXPERTISE.game_coder)
      const tritosHistory: { role: string; content: string }[] = []
      for (const m of history.slice(-2)) {
        const cleaned = m.role === 'assistant' ? stripPipelineMarkers(m.content) : m.content
        tritosHistory.push({ role: m.role, content: truncateMessage(cleaned, 1500) })
      }
      const specialistMessages: { role: string; content: string }[] = [
        { role: 'system', content: systemPrompt },
        ...tritosHistory,
        { role: 'user', content: truncateMessage(message, 2000) },
      ]
      const content = await callOpenRouter(OPENROUTER_FALLBACK_MODEL, specialistMessages, {
        temperature: 0.65,
        maxTokens: config.specialistMaxTokens,
        topP: 0.92,
      })
      let displayContent = content
        .replace(/<<TRIDENT_CONTEXT>>[\s\S]*?<<END_CONTEXT>>\n*/g, '')
        .replace(/<<TRIDENT_CHECK>>[\s\S]*?<<END_CHECK>>\n*/g, '')
        .trim()
      if (!displayContent) displayContent = content
      return {
        content: displayContent,
        agent: agentKey,
        tokensUsed: Math.round(content.split(/\s+/).length * 1.3),
        backend: 'openrouter-fallback',
        serverName: 'OpenRouter (automatic fallback from rate limit)',
        testVerdict: 'skipped',
        testFixesApplied: 0,
      }
    }
    // OpenRouter not configured, ask user to switch
    throw new ModelUnavailableError('tritos', SPECIALIST_MODEL, 'All Groq servers are currently rate-limited for Tritos.')
  }
  throw new Error('Could not get a response from any server. Please check your connection and try again.')
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json()
    const { message, agent, history, thinkingLevel, serverId, customKey, model, scale, forceOpenRouterSpecialist } = body as {
      message: string
      agent: string | null
      history: { role: string; content: string }[]
      thinkingLevel?: number
      serverId?: string
      customKey?: string
      // New model-track fields. Optional for backward compatibility with
      // clients still only sending thinkingLevel — see mapping below.
      model?: 'normal' | 'tritos'
      scale?: TritosScale
      forceOpenRouterSpecialist?: boolean
    }

    if (!message || typeof message !== 'string') {
      return NextResponse.json({ error: 'Missing message' }, { status: 400 })
    }

    let servers = getServers()

    // A user-supplied personal key takes priority and is used exclusively.
    if (customKey && customKey.trim()) {
      servers = [{ id: 'custom', name: 'Custom key', key: customKey.trim() }]
    } else if (servers.length === 0) {
      console.error('[TridentAI] No Groq keys found in env. Checked GROQ_SERVER_1_KEY..GROQ_SERVER_10_KEY, GROQ_API_KEY, GROQ_KEY, GROQ_API_KEYS.')
      return NextResponse.json(
        { error: 'No Groq API keys configured on the server. Set GROQ_SERVER_1_KEY (and optionally more) in your Vercel project environment variables, then redeploy.' },
        { status: 500 },
      )
    } else if (serverId && serverId !== 'auto') {
      // Try the requested server first, then fall back through the rest.
      const preferred = servers.find(s => s.id === serverId)
      if (preferred) servers = [preferred, ...servers.filter(s => s.id !== serverId)]
    }

    // ─── Simple-question fast path ────────────────────────────────────────
    // Detect greetings, thanks, meta questions, and short acknowledgments.
    // Route them directly to the fast 20b model, skipping PromptForge, the
    // 120b specialist, and the test agent entirely. Saves ~9K tokens and
    // ~6-8 seconds of latency on conversational messages.
    //
    // Conservative: requires matching a conversational pattern AND having
    // no technical indicators AND being short. Real coding questions always
    // go through the full pipeline.
    const simpleCheck = detectSimpleMessage(message)
    if (simpleCheck.isSimple) {
      try {
        const simpleRes = await fetch('https://api.groq.com/openai/v1/chat/completions', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${servers[0].key}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model: CONDUCTOR_MODEL,  // openai/gpt-oss-20b — fast & cheap
            messages: [
              { role: 'system', content: SIMPLE_PATH_SYSTEM },
              { role: 'user', content: message },
            ],
            temperature: 0.6,
            max_tokens: 256,
            top_p: 0.9,
          }),
        })

        if (simpleRes.ok) {
          const simpleData = await simpleRes.json()
          const simpleContent = simpleData.choices?.[0]?.message?.content?.trim()
          if (simpleContent) {
            console.log(`[TridentAI] simple path: ${simpleCheck.reason}`)
            return NextResponse.json({
              content: simpleContent,
              agent: 'simple',
              tokensUsed: Math.round(simpleContent.split(/\s+/).length * 1.3),
              backend: 'groq',
              serverName: `${servers[0].name} (simple)`,
              promptUpgraded: false,
              promptUpgradeReason: 'simple path',
              testVerdict: 'skipped',
              testFixesApplied: 0,
              simplePath: true,
            })
          }
        }
        // If the simple path failed, fall through to the full pipeline.
        console.warn(`[TridentAI] simple path failed (${simpleRes.status}), falling through to full pipeline`)
      } catch (simpleErr) {
        console.warn('[TridentAI] simple path error, falling through to full pipeline:', simpleErr)
      }
    }

    // ─── Model track resolution ────────────────────────────────────────────
    // Normal and Tritos are separate top-level models now, not points on one
    // thinking-level slider. Clients updated to the new UI send `model`
    // ('normal' | 'tritos') and `scale` explicitly. Older clients that only
    // send `thinkingLevel` are mapped for backward compatibility: level >= 85
    // still means "Tritos, standard scale" like it used to.
    const resolvedModel: 'normal' | 'tritos' = model ?? (
      (thinkingLevel ?? 0) >= 85 ? 'tritos' : 'normal'
    )

    if (resolvedModel === 'tritos') {
      // ─── Tritos branch — separate model, not a thinking tier ────────────
      // Scale-adaptive pipeline (see TRITOS_SCALE_CONFIG in lib/tritos.ts):
      //   1. Tritos PromptForge (OpenRouter, falls back to Groq 20b)
      //   2. Routing (keyword + 20b fallback)
      //   3. Specialist generates with skeptical prompt (Groq 120b, or
      //      OpenRouter's fallback model if forceOpenRouterSpecialist)
      //   4. Playtest (OpenRouter, falls back to Groq 20b)
      //   5. Fix pass(es) — up to TRITOS_SCALE_CONFIG[scale].maxFixPasses
      const resolvedScale: TritosScale = scale ?? 'standard'
      const tritosUpgrade = forceOpenRouterSpecialist
        ? { message, upgraded: false, reason: 'skipped (backup model request)', original: message }
        : await upgradePromptTritos(message, servers)
      const tritosResult = await runChatTritos(
        tritosUpgrade.message,
        agent ?? null,
        history || [],
        servers,
        resolvedScale,
        !!forceOpenRouterSpecialist,
      )
      return NextResponse.json({
        ...tritosResult,
        promptUpgraded: tritosUpgrade.upgraded,
        promptUpgradeReason: tritosUpgrade.reason,
        simplePath: false,
        tritosMode: true,
        model: 'tritos',
        scale: resolvedScale,
      })
    }

    // ─── Normal model — PromptForge, then the main pipeline ────────────────
    // Before we route / build messages / call the specialist model, we ask
    // the fast conductor model (openai/gpt-oss-20b, or OpenRouter if
    // configured) to AGGRESSIVELY rewrite the user's raw message into a
    // structured spec: Goal, Requirements, Constraints, Success Criteria,
    // Output Format — WITHOUT changing their intent. This is invisible to
    // the user: the upgraded prompt is sent to the specialist, but the user
    // only ever sees their own text in the UI. Failures here are non-fatal —
    // we fall back to the original message.
    //
    // Env vars:
    //   TRIDENT_PROMPT_UPGRADE_DISABLED=1   → turn the feature off entirely
    //   TRIDENT_PROMPT_UPGRADE_DEBUG=1      → verbose before/after logs
    //
    // Power users can also bypass the upgrade per-message by starting their
    // message with `//raw` (the prefix is stripped before the specialist sees it).
    //
    // Normal's own scale (draft/standard/extended/ultra) is still driven by
    // thinkingLevel internally — the UI maps its Model=Normal + Scale picker
    // to an equivalent thinkingLevel value when sending the request.
    const upgrade = forceOpenRouterSpecialist
      ? { message, upgraded: false, reason: 'skipped (backup model request)', original: message }
      : await upgradePrompt(message, servers)

    const result = await runChat(
      upgrade.message,
      agent ?? null,
      history || [],
      thinkingLevel ?? 0,
      servers,
      !!forceOpenRouterSpecialist,
    )

    // Surface upgrade + test metadata in the JSON response. The UI doesn't
    // render these fields, so the upgrade stays "secret" — but they're
    // visible in the browser DevTools Network tab for debugging / transparency.
    return NextResponse.json({
      ...result,
      promptUpgraded: upgrade.upgraded,
      promptUpgradeReason: upgrade.reason,
      simplePath: false,
      tritosMode: false,
      model: 'normal',
    })
  } catch (e: unknown) {
    // ModelUnavailableError: instead of a hard failure, offer the user the
    // choice to switch to the OpenRouter backup model (if configured) rather
    // than just erroring out. Returned as a normal 200 response with a
    // distinct shape so the UI can render an inline "switch backend?" prompt.
    if (e instanceof ModelUnavailableError) {
      console.warn(`[TridentAI] ${e.modelTrack} unavailable (${e.failedModel}): ${e.message}`)
      return NextResponse.json({
        needsModelSwitch: true,
        modelTrack: e.modelTrack,
        failedModel: e.failedModel,
        message: e.message,
        canSwitchToOpenRouter: isOpenRouterConfigured(),
      })
    }
    const errMsg = e instanceof Error ? e.message : 'Unknown error'
    console.error('[TridentAI] /api/trident-chat top-level error:', e)
    return NextResponse.json({ error: errMsg }, { status: 500 })
  }
}
