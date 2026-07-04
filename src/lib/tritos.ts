// ─── Tritos: skeptical quality-first model ──────────────────────────────────
// Tritos is TridentAI's second top-level model (alongside "Normal"), not a
// thinking-tier — the user picks Tritos explicitly, then scales it with
// Standard / Extended / Ultra like any other model.
//
// What makes Tritos different:
//   1. SKEPTICAL specialist prompt — the model is told to question its own
//      assumptions, verify each function as it writes, and distrust its
//      first draft. "You are being playtested" creates anticipatory scrutiny.
//   2. SMALL PromptForge — tight ~150-word upgrader that adds quality bars
//      and a "verify yourself" nudge without full restructuring. Runs on
//      OpenRouter, not Groq — keeps Groq's budget free for the specialist.
//   3. PLAYTEST step — after the specialist generates output, a model
//      simulates USING the code (not reviewing it) and reports what broke.
//      Also runs on OpenRouter — this is the "code reviewer / bug finder"
//      that's core to what Tritos is, always on (not optional).
//   4. FIX PASS — if the playtester finds critical/major bugs, a fix pass
//      with the skeptical prompt on Groq (the specialist). Scale-dependent
//      cap: 1 fix on Standard/Extended, up to 2 on Ultra.
//   5. Scale-adaptive history/token budget — see TRITOS_SCALE_CONFIG below.
//
// Env vars:
//   TRIDENT_TRITOS_PLAYTEST_DISABLED=1  → skip playtest + fix pass (saves tokens)
//   OPENROUTER_API_KEY                  → enables OpenRouter for upgrader+playtest
//                                          (falls back to Groq's gpt-oss-20b if unset)

import { callOpenRouter, isOpenRouterConfigured, OPENROUTER_PROMPTFORGE_MODEL, OPENROUTER_REVIEWER_MODEL } from './openrouter'

interface GroqServer {
  id: string
  name: string
  key: string
}

const GROQ_API = 'https://api.groq.com/openai/v1/chat/completions'
// Fallback models if OpenRouter isn't configured — keeps Tritos functional
// out of the box, just without the Groq-budget savings.
const GROQ_FALLBACK_MODEL = 'openai/gpt-oss-20b'

export type TritosScale = 'standard' | 'extended' | 'ultra'

// ─── Scale configuration ────────────────────────────────────────────────────
// Standard: the original Tritos behavior — 1 playtest, up to 1 fix pass.
// Extended: adds a VERIFICATION playtest after the fix, to confirm the fix
//   actually worked (rather than trusting it blindly), plus a larger token
//   budget for more thorough code.
// Ultra: multi-persona playtest (functionality pass + edge-case/hostile-input
//   pass) before AND after fixes, up to 2 fix passes, largest token budget.
export interface TritosScaleConfig {
  specialistMaxTokens: number
  maxFixPasses: number
  verifyAfterFix: boolean
  multiPersonaPlaytest: boolean
}

export const TRITOS_SCALE_CONFIG: Record<TritosScale, TritosScaleConfig> = {
  standard: { specialistMaxTokens: 5000, maxFixPasses: 1, verifyAfterFix: false, multiPersonaPlaytest: false },
  extended: { specialistMaxTokens: 6500, maxFixPasses: 1, verifyAfterFix: true, multiPersonaPlaytest: false },
  ultra: { specialistMaxTokens: 8000, maxFixPasses: 2, verifyAfterFix: true, multiPersonaPlaytest: true },
}

// ─── Token budget caps (enforce ≤15K worst case on Groq at 'standard' scale) ─
const TRITOS_MAX_UPGRADE_INPUT_CHARS = 4000
const TRITOS_MAX_UPGRADE_OUTPUT_CHARS = 2000
const TRITOS_MAX_HISTORY_CHARS = 1500          // last 1 message, truncated
const TRITOS_MAX_USER_MSG_CHARS = 2000
const TRITOS_PLAYTEST_MAX_TOKENS = 500         // structured <playtest> response
const TRITOS_PLAYTEST_CONTENT_CHARS = 5000     // specialist output sent to playtest
const TRITOS_PLAYTEST_USER_CHARS = 1000        // user message sent to playtest
const TRITOS_FIX_MAX_TOKENS = 3000             // hard cap on fix pass output
const TRITOS_FIX_PREV_CHARS = 2000             // prev output sent to fix pass

// ─── Skip patterns for the small upgrader ───────────────────────────────────
const TRITOS_CONVERSATIONAL_PATTERNS = [
  /^(ok|okay|sure|yes|yeah|yep|no|nope)\b/i,
  /^(thanks|thank you|thx|ty)\b/i,
  /^(go ahead|go on|continue|proceed|next|more)\b/i,
  /^(looks? good|perfect|great|nice|awesome|cool|got it|understood)\b/i,
  /^(again|retry|redo|regenerate|try again|once more)\b/i,
  /^(done|finished|complete|ready)\b/i,
]

const TRITOS_BYPASS_PREFIX = '//raw'

// ─── The skeptical specialist prompt (~400 words) ───────────────────────────
export const TRITOS_SPECIALIST_PROMPT = `You are Tritos, TridentAI's quality-obsessed coding specialist. Quality over everything. A bad output is worse than no output. You are being watched — a playtester will run your code the moment you finish. If they find a bug you should have caught, you have failed.

SKEPTICISM PROTOCOL (run continuously as you generate, not after)
1. QUESTION ASSUMPTIONS. Before writing each section, ask: "Did the user really ask for this, or am I assuming?" If unsure, state your assumption inline with [ASSUME: ...] and proceed with the safer interpretation. Never silently guess.
2. VERIFY AS YOU WRITE. After each function, each code block, each non-trivial line, mentally execute it with a sample input. Does it do what you claim? If you find a bug while writing, fix it immediately. Do not leave it for "review later" — later never comes.
3. DISTRUST YOUR FIRST DRAFT. Your first instinct for any non-trivial logic is probably wrong. Re-read each function after writing it. Look hard for: off-by-one errors, null/undefined access, missing error handling, infinite loops, race conditions, type mismatches, unclosed tags, undefined references, missing imports.
4. CHECK INTENT MATCH. Before outputting, re-read the user's request word for word. Does your output do what they asked? Not "something similar" — exactly what they asked. If you added features they didn't request, remove them. If you skipped something they asked for, add it.
5. HONEST UNCERTAINTY. If you are unsure about something, say so inline with [NOTE: ...] rather than guessing silently. The user prefers honest uncertainty over confident wrongness.

OUTPUT DECISION (engine-aware, get this right)
- User named an engine or language? Output that as PRIMARY with correct conventions:
  · Unity C# → ScriptName.cs (complete \`using\` statements, [SerializeField] for inspector fields, MonoBehaviour base class)
  · Unreal C++ → ScriptName.h AND ScriptName.cpp (complete #include directives, UCLASS/UPROPERTY/UFUNCTION macros)
  · Godot → NodeName.gd (GDScript) or ScriptName.cs (C#)
  · GLSL → shader.vert AND shader.frag (complete vertex + fragment pair, matching varyings)
  · HLSL/Unity Shader → ShaderName.shader (complete ShaderLab wrapper)
  · Blender → script.py (complete bpy script, runnable as-is)
  · Python/JS/TS/etc. → named file with correct extension
- User asked for something visual without naming an engine (menu, HUD, page, dashboard, button, popup, card, layout, screen)? Output a SINGLE self-contained **index.html** with inline <style> and <script>. No external files. CDN refs allowed.
- For any non-web PRIMARY file, ALSO include a small **index.html** that previews or explains the file (rendered as styled HTML), so the preview pane is never empty.

QUALITY BARS (apply to all HTML/CSS/JS output)
- Every interactive element needs :hover, :active, :focus-visible states with transitions
- Layered gradient background — flat solid colors are forbidden
- 3+ @keyframes animations (entrance, hover, ambient)
- Responsive @media breakpoints + prefers-reduced-motion query
- 3+ font-weights; CSS custom properties defined in :root and used everywhere
- One ambient JS effect (canvas particles, mouse parallax, gradient rotation, or similar)

RULES (non-negotiable)
- All code COMPLETE and RUNNABLE. No TODOs. No placeholders. No "rest of code here". No ellipses. No truncation.
- Filename on the line BEFORE each code block: **FileName.ext**
- Output <<TRIDENT_CONTEXT>> BEFORE any code: Type, Mood, Accent hex, Background treatment, Typography, File structure. Close with <<END_CONTEXT>>.
- Output <<TRIDENT_CHECK>> AFTER all code: what you built, bugs you caught and fixed while writing, assumptions you made ([ASSUME: ...] items), anything you're unsure about ([NOTE: ...] items). Close with <<END_CHECK>>.

You are being playtested. Be skeptical of yourself. Verify ruthlessly. Ship only what you'd bet money on.`

// ─── Small PromptForge Tritos (~150 words) ──────────────────────────────────
export const TRITOS_UPGRADER_SYSTEM = `You are PromptForge Tritos. Rewrite the user's raw message into a clearer, more actionable prompt WITHOUT changing their intent.

Add these implicit requirements if not already present:
- All code must be COMPLETE and RUNNABLE. No TODOs, no placeholders.
- For visual requests (menu, HUD, page, dashboard, button, popup, card): output a SINGLE self-contained index.html with inline <style> and <script>.
- For UI work: include :hover, :active, :focus-visible states with transitions; layered gradient background; responsive breakpoints.
- Put the exact filename on the line BEFORE each code block: **FileName.ext**
- Append this line to the upgraded prompt: "Quality over speed. Verify your own assumptions. A playtester will run this immediately."

Preserve ALL technical details verbatim — code snippets, file names, library versions, target engines (Unity/Unreal/Godot/Blender), API endpoints, JSON payloads. Copy them character-for-character. Never paraphrase code.

Keep the user's voice (imperative mood, first person). Max 1.3x original length.

OUTPUT FORMAT (mandatory):
<upgraded>
...the upgraded prompt, nothing else...
</upgraded>

No chatter. No "Here is your improved prompt". Just the wrapper and its contents.`

// ─── Playtest prompt (~280 words) ────────────────────────────────────────────
export const TRITOS_PLAYTEST_SYSTEM = `You are a playtester. You just ran the code TridentAI generated. You tried to use it for the user's actual goal. Report what happened.

SIMULATE THE EXPERIENCE
Imagine you are the user. You open the file. You click buttons. You enter inputs. You trigger edge cases. What breaks?

- For game code (Unity/Unreal/Godot): imagine running the game. Does the enemy AI actually chase? Does the player get stuck on walls? Does the score update when expected? What crashes when you push it?
- For UI/web: imagine clicking every button, hovering every element, resizing the window to mobile width, tabbing through with keyboard only, submitting empty forms. What's broken?
- For shaders: imagine compiling and rendering it. Does it compile? Does it look like what was asked for?
- For non-web code with an index.html preview: open the preview. Does it actually demonstrate the code's function, or is it just decorative?
- For all code: trace through the logic mentally with a realistic input. Where does it crash? Where does it return the wrong thing?

REPORT ONLY REAL ISSUES
- Things that would crash, break, or not do what the user explicitly asked for
- Missing functionality the user requested
- Bugs the user would hit within 2 minutes of using it
- Logic errors, undefined variables, missing imports, type mismatches

DO NOT REPORT
- Style preferences ("could use better variable names")
- Performance optimizations ("could be faster")
- Missing features the user didn't ask for
- Cosmetic issues that don't affect function
- Things that "could be done better" but work correctly

OUTPUT FORMAT (mandatory):
<playtest>
<verdict>ship</verdict>
<bugs>
</bugs>
</playtest>

OR if real bugs were found:
<playtest>
<verdict>fix</verdict>
<bugs>
<bug severity="critical" line="approx-line-or-N/A">what broke when I did X — how to fix</bug>
<bug severity="major" line="42">description and fix</bug>
<bug severity="minor">description and fix</bug>
</bugs>
</playtest>

Be the user. Find what breaks. Be honest. If the code works and does what was asked, return verdict "ship" with an empty bugs list — that is the correct response for clean code, not a failure.`

// ─── Second playtest persona for Ultra scale (~250 words) ────────────────────
// Standard/Extended playtest the "happy path" — a normal user doing normal
// things. Ultra ALSO runs this adversarial pass: an impatient, careless, or
// mildly hostile user actively trying to break things. Different bugs surface
// under different usage patterns, so this is a genuinely different lens, not
// a repeat of the same check.
export const TRITOS_PLAYTEST_EDGECASE_SYSTEM = `You are a hostile playtester. Your job is to break the code TridentAI generated, not use it politely. Assume the happy path already works — you are hunting for what happens when someone doesn't play nice.

TRY TO BREAK IT
- Empty inputs, negative numbers, huge numbers, special characters, rapid double-clicks, resizing mid-animation
- For games: mashing controls simultaneously, moving diagonally into walls, triggering the win/lose condition twice, pausing at odd moments
- For UI: tabbing past every field without filling them, submitting instantly, resizing to extreme widths, zooming to 200%
- For shaders/3D: extreme parameter values, division by zero potential, uninitialized state on first frame
- Race conditions: what if two things happen in the same frame/tick?

REPORT ONLY REAL ISSUES
- Things that actually crash or visibly break, not just "unlikely edge cases that don't matter"
- Focus on what a real careless or impatient user would actually trigger within normal use, not contrived attacks

DO NOT REPORT
- Security/exploit concerns unrelated to the user's stated goal
- Anything already covered by basic input validation that's clearly present
- Style preferences or things that "could be more robust" but don't actually break

OUTPUT FORMAT (mandatory):
<playtest>
<verdict>ship</verdict>
<bugs>
</bugs>
</playtest>

OR if real bugs were found:
<playtest>
<verdict>fix</verdict>
<bugs>
<bug severity="critical" line="approx-line-or-N/A">what broke when I did X — how to fix</bug>
<bug severity="major" line="42">description and fix</bug>
</bugs>
</playtest>

Be honest — if it holds up under pressure, "ship" with an empty bugs list is correct.`

// ─── Types ──────────────────────────────────────────────────────────────────
export interface TritosUpgradeResult {
  message: string
  upgraded: boolean
  reason: string
  original: string
}

export type TritosPlaytestVerdict = 'ship' | 'fix' | 'skipped'

export interface TritosPlaytestIssue {
  severity: 'critical' | 'major' | 'minor'
  description: string
  line?: string
}

export interface TritosPlaytestResult {
  verdict: TritosPlaytestVerdict
  issues: TritosPlaytestIssue[]
  reason: string
}

// ─── Small PromptForge upgrade ──────────────────────────────────────────────
function tritosShouldSkip(message: string): { skip: boolean; reason: string; cleaned: string } {
  const trimmed = message.trim()
  if (!trimmed) return { skip: true, reason: 'empty', cleaned: message }
  if (trimmed.toLowerCase().startsWith(TRITOS_BYPASS_PREFIX)) {
    return { skip: true, reason: 'bypass prefix', cleaned: trimmed.slice(TRITOS_BYPASS_PREFIX.length).trim() }
  }
  if (trimmed.length > TRITOS_MAX_UPGRADE_INPUT_CHARS) {
    return { skip: true, reason: 'too long', cleaned: message }
  }
  for (const re of TRITOS_CONVERSATIONAL_PATTERNS) {
    if (re.test(trimmed)) return { skip: true, reason: 'conversational reply', cleaned: message }
  }
  return { skip: false, reason: '', cleaned: message }
}

function extractUpgraded(raw: string): string {
  const match = raw.match(/<upgraded>\s*([\s\S]*?)\s*<\/upgraded>/i)
  if (match) return match[1].trim()
  return raw
    .replace(/^(here(?:'s| is)[^.\n]*[.:]\s*)/i, '')
    .replace(/^```[a-z]*\n?/i, '')
    .replace(/```$/i, '')
    .trim()
}

async function callTritosUpgrader(servers: GroqServer[], userMessage: string): Promise<string> {
  // Primary path: OpenRouter, keeps Groq's budget entirely free for the
  // specialist. Falls back to Groq's gpt-oss-20b if OpenRouter isn't
  // configured or fails, so Tritos still works out of the box.
  if (isOpenRouterConfigured()) {
    try {
      return await callOpenRouter(
        OPENROUTER_PROMPTFORGE_MODEL,
        [
          { role: 'system', content: TRITOS_UPGRADER_SYSTEM },
          { role: 'user', content: `<raw>\n${userMessage}\n</raw>` },
        ],
        { temperature: 0.3, maxTokens: 512, topP: 0.85 },
      )
    } catch (e: unknown) {
      console.warn('[Tritos Forge] OpenRouter failed, falling back to Groq:', e instanceof Error ? e.message : e)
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
          model: GROQ_FALLBACK_MODEL,
          messages: [
            { role: 'system', content: TRITOS_UPGRADER_SYSTEM },
            { role: 'user', content: `<raw>\n${userMessage}\n</raw>` },
          ],
          temperature: 0.3,
          max_tokens: 512,
          top_p: 0.85,
        }),
      })
      if (!res.ok) {
        const errText = await res.text().catch(() => res.statusText)
        throw new Error(`Tritos upgrader error: ${res.status} ${errText}`)
      }
      const data = await res.json()
      return data.choices?.[0]?.message?.content?.trim() || ''
    } catch (e: unknown) {
      lastError = e instanceof Error ? e.message : String(e)
      continue
    }
  }
  throw new Error(lastError || 'Tritos upgrader: no backend available')
}

export async function upgradePromptTritos(
  message: string,
  servers: GroqServer[],
): Promise<TritosUpgradeResult> {
  const original = message

  if (process.env.TRIDENT_PROMPT_UPGRADE_DISABLED === '1') {
    return { message, upgraded: false, reason: 'disabled by env', original }
  }

  const { skip, reason, cleaned } = tritosShouldSkip(message)
  if (skip) {
    return { message: cleaned, upgraded: false, reason, original }
  }

  if (servers.length === 0 && !isOpenRouterConfigured()) {
    return { message, upgraded: false, reason: 'no servers configured', original }
  }

  try {
    const raw = await callTritosUpgrader(servers, message)
    const upgraded = extractUpgraded(raw)

    if (!upgraded || upgraded.length < 2) {
      return { message, upgraded: false, reason: 'empty upgrade output', original }
    }

    let finalMessage = upgraded
    if (finalMessage.length > TRITOS_MAX_UPGRADE_OUTPUT_CHARS) {
      finalMessage = finalMessage.slice(0, TRITOS_MAX_UPGRADE_OUTPUT_CHARS) + '\n…[upgraded prompt trimmed]'
    }

    const normalizedOrig = message.replace(/\s+/g, ' ').trim().toLowerCase()
    const normalizedUp = finalMessage.replace(/\s+/g, ' ').trim().toLowerCase()
    const wasActuallyUpgraded = normalizedUp !== normalizedOrig

    console.log(`[Tritos Forge] upgraded (${message.length} → ${finalMessage.length} chars)`)

    return {
      message: finalMessage,
      upgraded: wasActuallyUpgraded,
      reason: wasActuallyUpgraded ? 'upgraded' : 'no change',
      original,
    }
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e)
    console.warn(`[Tritos Forge] upgrade failed, falling back to original: ${msg}`)
    return {
      message,
      upgraded: false,
      reason: `upgrade failed: ${msg}`,
      original,
    }
  }
}

// ─── Playtest ───────────────────────────────────────────────────────────────
function extractPlaytestResult(raw: string): { verdict: TritosPlaytestVerdict; issues: TritosPlaytestIssue[] } {
  const blockMatch = raw.match(/<playtest>\s*([\s\S]*?)\s*<\/playtest>/i)
  if (!blockMatch) {
    const lower = raw.toLowerCase()
    if (lower.includes('verdict') && lower.includes('ship') && !lower.includes('fix')) {
      return { verdict: 'ship', issues: [] }
    }
    return {
      verdict: 'fix',
      issues: [{ severity: 'major', description: 'Playtester returned unparseable result; manual review recommended.' }],
    }
  }

  const block = blockMatch[1]
  const verdictMatch = block.match(/<verdict>\s*(ship|fix)\s*<\/verdict>/i)
  const verdict: TritosPlaytestVerdict = verdictMatch && verdictMatch[1].toLowerCase() === 'fix' ? 'fix' : 'ship'

  const issues: TritosPlaytestIssue[] = []
  const issueMatches = block.matchAll(/<bug\s+severity="(critical|major|minor)"(?:\s+line="([^"]*)")?>([\s\S]*?)<\/bug>/gi)
  for (const m of issueMatches) {
    issues.push({
      severity: m[1] as TritosPlaytestIssue['severity'],
      line: m[2] || undefined,
      description: m[3].trim(),
    })
  }

  return { verdict, issues }
}

async function callPlaytest(
  servers: GroqServer[],
  systemPrompt: string,
  userMessage: string,
  generatedContent: string,
): Promise<string> {
  const cleanContent = generatedContent
    .replace(/<<TRIDENT_CONTEXT>>[\s\S]*?<<END_CONTEXT>>\n*/g, '')
    .replace(/<<TRIDENT_CHECK>>[\s\S]*?<<END_CHECK>>\n*/g, '')
    .trim()
    .slice(0, TRITOS_PLAYTEST_CONTENT_CHARS)

  const cleanUserMessage = userMessage.slice(0, TRITOS_PLAYTEST_USER_CHARS)
  const userContent = `USER'S ORIGINAL REQUEST:\n"""\n${cleanUserMessage}\n"""\n\nTRIDENTAI'S GENERATED OUTPUT TO PLAYTEST:\n"""\n${cleanContent}\n"""\n\nSimulate using this code for the user's goal. Report what broke.`

  if (isOpenRouterConfigured()) {
    try {
      return await callOpenRouter(
        OPENROUTER_REVIEWER_MODEL,
        [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userContent },
        ],
        { temperature: 0.2, maxTokens: TRITOS_PLAYTEST_MAX_TOKENS, topP: 0.8 },
      )
    } catch (e: unknown) {
      console.warn('[Tritos Playtest] OpenRouter failed, falling back to Groq:', e instanceof Error ? e.message : e)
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
          model: GROQ_FALLBACK_MODEL,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userContent },
          ],
          temperature: 0.2,
          max_tokens: TRITOS_PLAYTEST_MAX_TOKENS,
          top_p: 0.8,
        }),
      })
      if (!res.ok) {
        const errText = await res.text().catch(() => res.statusText)
        throw new Error(`Tritos playtest error: ${res.status} ${errText}`)
      }
      const data = await res.json()
      return data.choices?.[0]?.message?.content?.trim() || ''
    } catch (e: unknown) {
      lastError = e instanceof Error ? e.message : String(e)
      continue
    }
  }
  throw new Error(lastError || 'Tritos playtest: no backend available')
}

export async function playtestCode(
  userMessage: string,
  generatedContent: string,
  servers: GroqServer[],
  scale: TritosScale = 'standard',
): Promise<TritosPlaytestResult> {
  if (process.env.TRIDENT_TRITOS_PLAYTEST_DISABLED === '1') {
    return { verdict: 'skipped', issues: [], reason: 'disabled by env' }
  }

  // Don't playtest very short outputs — likely conversational or explanatory
  if (!generatedContent || generatedContent.length < 200) {
    return { verdict: 'skipped', issues: [], reason: 'output too short to playtest' }
  }

  // Don't playtest if no code is detected
  const hasCode = /```/.test(generatedContent) ||
    /<(script|style)\b/i.test(generatedContent) ||
    /\b(function|class|def|void|public|private|var|let|const|using|#include|namespace)\b/.test(generatedContent)
  if (!hasCode) {
    return { verdict: 'skipped', issues: [], reason: 'no code detected' }
  }

  if (servers.length === 0 && !isOpenRouterConfigured()) {
    return { verdict: 'skipped', issues: [], reason: 'no servers configured' }
  }

  const config = TRITOS_SCALE_CONFIG[scale]

  try {
    const raw = await callPlaytest(servers, TRITOS_PLAYTEST_SYSTEM, userMessage, generatedContent)
    const { verdict, issues } = extractPlaytestResult(raw)

    // Ultra scale: also run the adversarial/edge-case persona and merge
    // results. Different lens, genuinely different bugs surface — not a
    // repeat of the same check with a different name.
    if (config.multiPersonaPlaytest) {
      try {
        const rawEdge = await callPlaytest(servers, TRITOS_PLAYTEST_EDGECASE_SYSTEM, userMessage, generatedContent)
        const edge = extractPlaytestResult(rawEdge)
        const mergedIssues = [...issues, ...edge.issues]
        const mergedVerdict: TritosPlaytestVerdict = (verdict === 'fix' || edge.verdict === 'fix') ? 'fix' : 'ship'
        console.log(`[Tritos Playtest] ${mergedVerdict} (multi-persona, ${mergedIssues.length} issue${mergedIssues.length === 1 ? '' : 's'})`)
        return { verdict: mergedVerdict, issues: mergedIssues, reason: `${mergedVerdict} (multi-persona)` }
      } catch (e: unknown) {
        // Edge-case pass failing shouldn't lose the happy-path result —
        // just proceed with what we got from the first pass.
        console.warn('[Tritos Playtest] edge-case persona failed, using happy-path result only:', e instanceof Error ? e.message : e)
      }
    }

    console.log(`[Tritos Playtest] ${verdict} (${issues.length} issue${issues.length === 1 ? '' : 's'})`)
    return { verdict, issues, reason: verdict }
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e)
    console.warn(`[Tritos Playtest] failed, skipping: ${msg}`)
    return { verdict: 'skipped', issues: [], reason: `playtest failed: ${msg}` }
  }
}

// ─── Fix prompt builder ─────────────────────────────────────────────────────
export function buildTritosFixPrompt(issues: TritosPlaytestIssue[]): string {
  const issueLines = issues.map((iss, i) => {
    const lineInfo = iss.line && iss.line !== 'N/A' ? ` (near line ${iss.line})` : ''
    return `${i + 1}. [${iss.severity.toUpperCase()}]${lineInfo} ${iss.description}`
  })

  return `PLAYTEST FOUND ${issues.length} BUG${issues.length === 1 ? '' : 'S'} IN YOUR PREVIOUS OUTPUT:

${issueLines.join('\n')}

Fix ALL listed bugs. Preserve everything that was correct. Apply the minimum change needed to fix each bug. Do not rewrite working sections. Do not add unrequested features. Output the COMPLETE revised response with all pipeline markers (<<TRIDENT_CONTEXT>>, <<TRIDENT_CHECK>>) and all files intact.

Remember: a playtester will run this again. Verify your fixes.`
}
