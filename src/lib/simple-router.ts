// ─── Simple-question fast path ──────────────────────────────────────────────
// Detects messages that are OBVIOUSLY conversational / non-technical and
// routes them directly to the fast 20b model, skipping PromptForge, the
// specialist 120b model, and the test agent entirely.
//
// Why: a user saying "hello" or "thanks" should not wait 8 seconds for a
// 120b specialist call + a 20b upgrade call + a 20b test call. They should
// get an instant response from the cheap fast model.
//
// EXTREMELY CONSERVATIVE by design. A real coding question misrouted to the
// 20b model would produce a much worse answer. False positives (sending a
// real question to the simple path) are far worse than false negatives
// (sending "hello" through the full pipeline). When in doubt, do NOT route
// to simple.

// Conversational patterns — the message must be DOMINATED by one of these.
// We require the match to cover most of the message, not just the first word,
// so "sup, make a game" does NOT match (the "make a game" part is a task).
const CONVERSATIONAL_PATTERNS = [
  // Pure greetings — message is JUST a greeting, maybe with a name/punctuation.
  /^(hi|hey|hello|yo|sup|howdy|hola|greetings|good (morning|afternoon|evening))\b[!.?\s]*$/i,
  // Thanks — message is JUST thanks, nothing else.
  /^(thanks|thank you|thx|ty|appreciate it|cheers)\b[!.?\s]*$/i,
  // Farewells
  /^(bye|goodbye|see ya|see you|cya|later|good night)\b[!.?\s]*$/i,
  // Meta questions about the AI itself — "who are you", "what can you do"
  /^(who are you|what are you|what can you do|what do you do|how do you work|are you (an? )?ai|are you (a )?bot|what's your name)\??\s*$/i,
  // Wellbeing
  /^(how are you|how's it going|how are things|what's up|how do you do)\??\s*$/i,
  // Simple acknowledgments — EXACT match only, no additional content.
  /^(ok|okay|sure|yes|yeah|yep|no|nope|got it|understood|sounds good|will do|cool|nice|awesome|perfect)\s*[.!?]?$/,
  // Help / capabilities — short form only
  /^(help|what can you help with)\??\s*$/i,
]

// Task-intent indicators — if ANY of these appear, do NOT route to simple.
// These catch requests that look conversational but are actually tasks.
const TASK_INTENT_INDICATORS = [
  // Request verbs (imperative mood = user wants something done)
  /\b(make|build|create|design|write|fix|debug|explain|implement|add|remove|update|change|generate|produce|develop|code|program|draw|paint|render|animate|simulate|test|review|refactor|optimize|convert|translate|compile|run|execute|deploy|install|setup|configure)\b/i,
  // Task nouns (user is naming a thing they want)
  /\b(game|app|application|website|webpage|web page|page|site|program|script|tool|function|class|component|feature|system|menu|hud|ui|interface|dashboard|landing|page|form|button|popup|modal|card|screen|layout|shader|model|mesh|texture|animation|particle|effect|vfx|sprite|tilemap|level|character|enemy|player|weapon|item|inventory|quest|dialogue|cutscene|save|load|score|leaderboard|achievement|settings|options|pause|main menu|game over)\b/i,
  // Question forms that imply a task
  /\b(how (do|to|can)|what's the|show me|give me|can you|could you|would you|please)\b/i,
  // Engine / tech keywords (strong signal)
  /\b(unity|unreal|godot|blender|opengl|webgl|directx|vulkan|html|css|javascript|typescript|python|c\+\+|c#|java|rust|go|php|ruby|swift|kotlin|glsl|hlsl|shader|api|endpoint|json|sql|database)\b/i,
]

// Technical indicators (kept from before — code-like patterns)
const TECHNICAL_INDICATORS = [
  /```/,                            // code block
  /\bfunction\s+\w+/i,              // function declaration
  /\bclass\s+\w+/i,                 // class declaration
  /\b(def|var|let|const|import|export|include|using|namespace)\b/i,
  /[{};=]{2,}/,                    // code-like punctuation clusters
  /\b\d+\s*(px|em|rem|vh|vw|%|ms|s|fps|hz)\b/i,  // CSS/timing units
  /[a-z_]+\.(cs|cpp|h|py|js|ts|html|css|glsl|hlsl|gd|shader)\b/i, // file references
]

export interface SimpleRouteResult {
  /** True if this message should bypass the full pipeline and go to the 20b model. */
  isSimple: boolean
  /** Reason for the decision (logged, not surfaced in UI). */
  reason: string
}

/**
 * Decide whether a message is "simple" — a greeting, thanks, meta question,
 * or short acknowledgment that doesn't need the full specialist pipeline.
 *
 * EXTREMELY CONSERVATIVE. Requires ALL of:
 *   (a) matching a conversational pattern that covers MOST of the message
 *   (b) containing NO task-intent indicators (no "make", "build", "game", etc.)
 *   (c) containing NO technical indicators (no code, no engine names)
 *   (d) being very short (< 120 chars, < 20 words)
 *
 * This four-way AND makes it nearly impossible for a real task to slip
 * through. The cost of a false positive (real task → 20b model → bad answer)
 * is much higher than a false negative ("hello" → full pipeline → 8s wait).
 */
export function detectSimpleMessage(message: string): SimpleRouteResult {
  const trimmed = message.trim()

  if (!trimmed) return { isSimple: false, reason: 'empty' }

  // Length guard — very tight. Simple messages are SHORT.
  if (trimmed.length > 120) {
    return { isSimple: false, reason: 'too long for simple path' }
  }

  // Word count guard — very tight.
  const wordCount = trimmed.split(/\s+/).length
  if (wordCount > 20) {
    return { isSimple: false, reason: 'too many words for simple path' }
  }

  // Task-intent guard — if ANY task verb or task noun appears, NOT simple.
  // This is the critical fix: "sup, make a game" has "make" (verb) + "game"
  // (noun) → NOT simple. "hello, can you help with my Unity script?" has
  // "can you" + "Unity" + "script" → NOT simple.
  for (const re of TASK_INTENT_INDICATORS) {
    if (re.test(trimmed)) {
      return { isSimple: false, reason: 'contains task-intent indicator' }
    }
  }

  // Technical indicator guard — code-like patterns.
  for (const re of TECHNICAL_INDICATORS) {
    if (re.test(trimmed)) {
      return { isSimple: false, reason: 'contains technical indicator' }
    }
  }

  // Conversational pattern match — must match one of the strict patterns.
  // Patterns are anchored to cover the WHOLE message (with $), so
  // "hello, make a game" would NOT match ^hello\b[!.?\s]*$ because of the
  // trailing content. (Though the task-intent guard above would already
  // have caught it.)
  for (const re of CONVERSATIONAL_PATTERNS) {
    if (re.test(trimmed)) {
      return { isSimple: true, reason: 'matched conversational pattern' }
    }
  }

  return { isSimple: false, reason: 'no conversational pattern matched' }
}

/**
 * System prompt for the simple-path 20b call. Friendly, brief, identifies
 * as TridentAI. Does NOT impose the tier system or pipeline markers — those
 * are for code generation, not chitchat.
 */
export const SIMPLE_PATH_SYSTEM = `You are TridentAI, a friendly AI coding assistant. The user sent a simple conversational message. Respond warmly and briefly (1-3 sentences). If they greet you, greet back and ask what they're building. If they ask who you are, say you're TridentAI and you help with game development, UI, shaders, and general programming. If they thank you, acknowledge and offer to help with the next thing. Do NOT produce code unless explicitly asked. Do NOT use markdown headers or code blocks for these simple replies — just plain conversational text.`
