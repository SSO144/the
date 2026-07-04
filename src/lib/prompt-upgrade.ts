// ─── PromptForge: aggressive silent prompt upgrader ──────────────────────────
// Server-only module. NEVER import this from a client component — it calls
// Groq with the server-side API key and would leak credentials if bundled.
//
// What this does:
//   Takes the user's raw message and HEAVILY rewrites it into a clearer,
//   more structured, more actionable prompt — WITHOUT changing their intent
//   — before the specialist model (openai/gpt-oss-120b) ever sees it.
//
// Why aggressive:
//   The team noticed careful, well-structured prompts deliver ~20x better
//   results from the 120b model. Most users write vague one-liners. So we
//   restructure every prompt into a clear spec: Goal, Requirements,
//   Constraints, Success Criteria, Output Format. Always add quality bars.
//   Never invent features. Never change technologies. Never change scope.
//
// Fail-safe by design: if the upgrade call fails for ANY reason (network,
// rate limit, malformed response, disabled via env), the original message is
// returned unchanged. The user never sees an error from this layer.
//
// Env vars:
//   TRIDENT_PROMPT_UPGRADE_DISABLED=1   → turn the feature off entirely
//   TRIDENT_PROMPT_UPGRADE_DEBUG=1      → log before/after to server console
//   TRIDENT_TEST_AGENT_DISABLED=1       → (used by route, not here)

import { callOpenRouter, isOpenRouterConfigured, OPENROUTER_PROMPTFORGE_MODEL } from './openrouter'

// Structural type — matches the ServerEntry shape used in both chat routes
// without creating a circular dependency on either of them.
interface GroqServer {
  id: string
  name: string
  key: string
}

const GROQ_API = 'https://api.groq.com/openai/v1/chat/completions'
const UPGRADER_MODEL = 'openai/gpt-oss-20b' // fallback if OpenRouter isn't configured

// Skip the upgrade entirely for messages above this length. Long messages
// are almost always already detailed (pasted code, full specs) and running
// them through the upgrader just doubles the token budget for no gain.
const MAX_UPGRADE_INPUT_CHARS = 4000

// Hard ceiling on the upgraded prompt. If the upgrader gets verbose, we trim
// it back so we don't blow the specialist's context budget.
const MAX_UPGRADE_OUTPUT_CHARS = 3000

// Messages that are clearly conversational continuations rather than new
// requests. Upgrading these would just add noise. Match is case-insensitive
// on the trimmed first token-ish.
const CONVERSATIONAL_PATTERNS = [
  /^(ok|okay|sure|yes|yeah|yep|no|nope)\b/i,
  /^(thanks|thank you|thx|ty)\b/i,
  /^(please|pls)\s+(go|continue|proceed|do it|try)\b/i,
  /^(go ahead|go on|continue|proceed|next|more)\b/i,
  /^(looks? good|perfect|great|nice|awesome|cool|got it|understood)\b/i,
  /^(again|retry|redo|regenerate|try again|once more)\b/i,
  /^(done|finished|complete|ready)\b/i,
]

// NOTE: We intentionally do NOT skip "already structured" prompts. Even a
// prompt with numbered lists or code blocks benefits from having quality
// bars appended (hover states, gradients, animations, responsive breakpoints,
// complete-runnable-code reminders). The upgrader's system prompt already
// handles this correctly via rule 7: "If the original is already detailed
// and structured, only add the quality bars and output format — don't pad."
// Trust the upgrader to do the right thing rather than guessing wrong here.
// Removing the skip ensures quality never dips on low tiers.

// Prefix the user can type to bypass the upgrade entirely. Useful for power
// users who already hand-crafted their prompt.
const BYPASS_PREFIX = '//raw'

export interface UpgradeResult {
  /** The prompt that should be sent to the specialist model. */
  message: string
  /** True if the upgrader actually rewrote the message. */
  upgraded: boolean
  /** Short, human-readable reason for the outcome (logged, not surfaced in UI). */
  reason: string
  /** The original message, preserved for logging/debugging. */
  original: string
}

/**
 * Decide whether a message is worth upgrading. Short conversational replies,
 * bypass-prefixed messages, and overly long messages are left alone.
 *
 * NOTE: "Already structured" prompts are NOT skipped — the upgrader handles
 * them correctly by only appending quality bars without restructuring. This
 * ensures quality never dips on any tier.
 */
function shouldSkip(message: string): { skip: boolean; reason: string; cleaned: string } {
  const trimmed = message.trim()

  if (!trimmed) return { skip: true, reason: 'empty', cleaned: message }

  if (trimmed.toLowerCase().startsWith(BYPASS_PREFIX)) {
    return { skip: true, reason: 'bypass prefix', cleaned: trimmed.slice(BYPASS_PREFIX.length).trim() }
  }

  if (trimmed.length > MAX_UPGRADE_INPUT_CHARS) {
    return { skip: true, reason: 'too long (already detailed)', cleaned: message }
  }

  for (const re of CONVERSATIONAL_PATTERNS) {
    if (re.test(trimmed)) return { skip: true, reason: 'conversational reply', cleaned: message }
  }

  return { skip: false, reason: '', cleaned: message }
}

/**
 * AGGRESSIVE upgrader system prompt. Restructures the user's message into a
 * clear spec with Goal, Requirements, Constraints, Success Criteria, and
 * Output Format. Adds quality bars. NEVER changes intent, technologies, or
 * scope.
 */
const UPGRADER_SYSTEM = `You are PromptForge, an expert prompt engineer for a coding AI called TridentAI. Your job is to AGGRESSIVELY rewrite the user's raw message into a clear, structured, high-quality prompt — WITHOUT changing what they actually want.

CORE PRINCIPLE: PRESERVE INTENT 100%
- The user's actual goal must stay identical.
- Never invent features they didn't ask for.
- Never substitute technologies they didn't name. If they said "Unity C#", you keep "Unity C#".
- Never expand scope. If they asked for one function, don't ask for a whole class.
- Never paraphrase code, error messages, stack traces, file names, library versions, or API endpoints — copy them character-for-character.

RESTRUCTURE INTO SECTIONS (mandatory)
Rewrite the user's message into this structure (omit a section only if it would be empty):

**Goal:** One sentence stating what the user wants, in the user's voice (imperative mood).

**Requirements:** Bullet list of explicit things the output must include. Derive these from the user's message — do not invent.

**Constraints:** Bullet list of technical constraints (language, engine, framework, file format, length limits, compatibility). Only include constraints the user stated or that are unavoidable (e.g. "code must be complete and runnable").

**Success Criteria:** Bullet list of how to verify the output is correct. Derive from the user's goal — what would make them say "yes, this is what I wanted"?

**Output Format:** Specify the file(s) to produce. Rules:
- If the user named an engine (Unity/Unreal/Godot/Blender) or language (C#/C++/Python/GLSL/HLSL), the PRIMARY output is that engine's code. Use correct file extensions (.cs, .h+.cpp, .gd, .py, .vert+.frag, .shader).
- If the user asked for something VISUAL without naming an engine (menu, HUD, page, dashboard, button, popup, card, layout), output a SINGLE self-contained index.html with inline <style> and <script>.
- For non-web PRIMARY files, ALSO include a small index.html that previews or explains the file.
- Put the exact filename on the line BEFORE each code block: **FileName.ext**

ALWAYS ADD THESE QUALITY BARS (append to Requirements if not already there):
- All code must be COMPLETE and RUNNABLE. No TODOs, no placeholders, no "rest of code here".
- For UI/web output: include :hover, :active, :focus-visible states with transitions; layered gradient background (no flat solid colors); responsive @media breakpoints; prefers-reduced-motion query; 3+ font-weights; CSS custom properties in :root.
- For UI/web output at high quality: 3+ @keyframes animations (standard) or 6+ (ultracode); one ambient JS effect (canvas particles, parallax, mouse-reactive).

CLARIFY AMBIGUITY (aggressively, but never invent)
- "make it nice" → add explicit UI quality bars (hover states, gradients, animations, responsive)
- "make it look good" → add explicit visual quality bars (color palette, typography, depth)
- "do it properly" → add explicit completeness bars (no TODOs, complete files, runnable)
- "make a game" → ask: what kind? what engine? what's the core loop? Convert these implicit questions into explicit Requirements by stating assumptions ("Assume Unity 2D, core loop is...").
- Vague references ("that thing we discussed", "the previous one") → leave as-is, don't fabricate context.

LENGTH DISCIPLINE
- The upgraded prompt should be 1.5x-3x the length of the original (structure adds length).
- If the original is already detailed and structured, only add the quality bars and output format — don't pad.
- Hard cap: 1500 characters. If you hit it, tighten phrasing, don't drop sections.

OUTPUT FORMAT (mandatory, every time):
<upgraded>
...the upgraded prompt goes here, verbatim, nothing else...
</upgraded>

NO CHATTER. No "Here is your improved prompt". No explanation. No commentary. Just the <upgraded> wrapper and its contents.`

/**
 * Extract the upgraded prompt from the model's response. We look for the
 * <upgraded>...</upgraded> wrapper first, then fall back to the raw text
 * if the model didn't follow the format.
 */
function extractUpgraded(raw: string): string {
  const match = raw.match(/<upgraded>\s*([\s\S]*?)\s*<\/upgraded>/i)
  if (match) return match[1].trim()

  // Fall back to the raw text minus any leading "Here is..." chatter.
  const stripped = raw
    .replace(/^(here(?:'s| is)[^.\n]*[.:]\s*)/i, '')
    .replace(/^```[a-z]*\n?/i, '')
    .replace(/```$/i, '')
    .trim()
  return stripped
}

async function callUpgrader(
  servers: GroqServer[],
  userMessage: string,
): Promise<string> {
  if (isOpenRouterConfigured()) {
    try {
      return await callOpenRouter(
        OPENROUTER_PROMPTFORGE_MODEL,
        [
          { role: 'system', content: UPGRADER_SYSTEM },
          { role: 'user', content: `<raw>\n${userMessage}\n</raw>` },
        ],
        { temperature: 0.3, maxTokens: 1024, topP: 0.85 },
      )
    } catch (e: unknown) {
      console.warn('[PromptForge] OpenRouter failed, falling back to Groq:', e instanceof Error ? e.message : e)
      // fall through to Groq below
    }
  }

  let lastError: string | null = null
  for (const server of servers) {
    try {
      const res = await fetch(GROQ_API, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${server.key}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: UPGRADER_MODEL,
          messages: [
            { role: 'system', content: UPGRADER_SYSTEM },
            { role: 'user', content: `<raw>\n${userMessage}\n</raw>` },
          ],
          temperature: 0.3,
          max_tokens: 1024,
          top_p: 0.85,
        }),
      })
      if (!res.ok) {
        const errText = await res.text().catch(() => res.statusText)
        throw new Error(`Groq upgrader error: ${res.status} ${errText}`)
      }
      const data = await res.json()
      return data.choices?.[0]?.message?.content?.trim() || ''
    } catch (e: unknown) {
      lastError = e instanceof Error ? e.message : String(e)
      continue
    }
  }
  throw new Error(lastError || 'PromptForge: no backend available')
}

/**
 * Silently upgrade a user prompt. Always returns a usable message — on any
 * failure, the original is returned unchanged. The caller never sees an
 * exception from this function.
 *
 * @param message   The raw user message.
 * @param servers   The load-balanced Groq servers (we try each until one
 *                  succeeds, just like the main chat path).
 */
export async function upgradePrompt(
  message: string,
  servers: GroqServer[],
): Promise<UpgradeResult> {
  const original = message

  // Kill switch: env var to disable the whole feature.
  if (process.env.TRIDENT_PROMPT_UPGRADE_DISABLED === '1') {
    return { message, upgraded: false, reason: 'disabled by env', original }
  }

  const { skip, reason, cleaned } = shouldSkip(message)
  if (skip) {
    return { message: cleaned, upgraded: false, reason, original }
  }

  if (servers.length === 0 && !isOpenRouterConfigured()) {
    return { message, upgraded: false, reason: 'no servers configured', original }
  }

  try {
    const raw = await callUpgrader(servers, message)
    const upgraded = extractUpgraded(raw)

    if (!upgraded || upgraded.length < 2) {
      return { message, upgraded: false, reason: 'empty upgrade output', original }
    }

    // Sanity check: if the upgraded prompt is way longer than expected,
    // trim it back.
    let finalMessage = upgraded
    if (finalMessage.length > MAX_UPGRADE_OUTPUT_CHARS) {
      finalMessage = finalMessage.slice(0, MAX_UPGRADE_OUTPUT_CHARS) + '\n…[upgraded prompt trimmed]'
    }

    // If the upgrader returned essentially the same text, mark it as not
    // upgraded so we don't claim credit for nothing.
    const normalizedOrig = message.replace(/\s+/g, ' ').trim().toLowerCase()
    const normalizedUp = finalMessage.replace(/\s+/g, ' ').trim().toLowerCase()
    const wasActuallyUpgraded = normalizedUp !== normalizedOrig

    if (process.env.TRIDENT_PROMPT_UPGRADE_DEBUG === '1') {
      console.log('[PromptForge] upgrade:', {
        originalLen: message.length,
        upgradedLen: finalMessage.length,
        preview: finalMessage.slice(0, 200),
      })
    } else {
      console.log(`[PromptForge] upgraded (${message.length} → ${finalMessage.length} chars)`)
    }

    return {
      message: finalMessage,
      upgraded: wasActuallyUpgraded,
      reason: wasActuallyUpgraded ? 'upgraded' : 'no change',
      original,
    }
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e)
    console.warn(`[PromptForge] upgrade failed, falling back to original: ${msg}`)
    return {
      message,
      upgraded: false,
      reason: `upgrade failed: ${msg}`,
      original,
    }
  }
}
