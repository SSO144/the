// ─── OpenRouter client ──────────────────────────────────────────────────────
// Used for auxiliary tasks (PromptForge prompt-upgrading, code review / bug
// finding) so Groq's scarce, shared org-wide TPM budget stays free for actual
// code generation on the specialist model. Also used as an emergency fallback
// backend when Groq is fully rate-limited and the user opts to switch.
//
// Env vars:
//   OPENROUTER_API_KEY             (required — get one at openrouter.ai/keys)
//   OPENROUTER_PROMPTFORGE_MODEL   (default: mistralai/mistral-7b-instruct)
//   OPENROUTER_REVIEWER_MODEL      (default: qwen/qwen-2.5-72b-instruct)
//   OPENROUTER_FALLBACK_MODEL      (default: meta-llama/llama-3.1-70b-instruct)
//   OPENROUTER_SITE_URL            (optional — sent as HTTP-Referer, cosmetic)

const OPENROUTER_API = 'https://openrouter.ai/api/v1/chat/completions'

export const OPENROUTER_PROMPTFORGE_MODEL =
  process.env.OPENROUTER_PROMPTFORGE_MODEL || 'mistralai/mistral-7b-instruct'
export const OPENROUTER_REVIEWER_MODEL =
  process.env.OPENROUTER_REVIEWER_MODEL || 'qwen/qwen-2.5-72b-instruct'
// Used only when the user explicitly opts to switch backends after Groq is
// fully rate-limited — needs to be a genuinely strong model, not a cheap one,
// since it's standing in for the specialist generation itself.
export const OPENROUTER_FALLBACK_MODEL =
  process.env.OPENROUTER_FALLBACK_MODEL || 'meta-llama/llama-3.1-70b-instruct'

export function isOpenRouterConfigured(): boolean {
  const key = process.env.OPENROUTER_API_KEY
  return !!(key && key.trim())
}

export async function callOpenRouter(
  model: string,
  messages: { role: string; content: string }[],
  opts: { temperature?: number; maxTokens?: number; topP?: number } = {},
): Promise<string> {
  const apiKey = process.env.OPENROUTER_API_KEY
  if (!apiKey || !apiKey.trim()) {
    throw new Error('OpenRouter is not configured (missing OPENROUTER_API_KEY env var)')
  }

  const res = await fetch(OPENROUTER_API, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiKey.trim()}`,
      'Content-Type': 'application/json',
      // OpenRouter uses these for attribution on their leaderboard — optional,
      // doesn't affect functionality if left as defaults.
      'HTTP-Referer': process.env.OPENROUTER_SITE_URL || 'https://tridentai.app',
      'X-Title': 'TridentAI',
    },
    body: JSON.stringify({
      model,
      messages,
      temperature: opts.temperature ?? 0.4,
      max_tokens: opts.maxTokens ?? 800,
      top_p: opts.topP ?? 0.9,
    }),
  })

  if (!res.ok) {
    const errText = await res.text().catch(() => res.statusText)
    throw new Error(`OpenRouter error: ${res.status} ${errText}`)
  }

  const data = await res.json()
  const content = data.choices?.[0]?.message?.content?.trim()
  if (!content) {
    throw new Error('OpenRouter returned an empty response')
  }
  return content
}
