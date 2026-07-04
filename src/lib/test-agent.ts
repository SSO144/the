// ─── Test agent: post-generation code review + bug fix ──────────────────────
// After the specialist produces output, this agent reviews it for REAL bugs
// (logic errors, undefined vars, missing imports, broken HTML, intent
// mismatch). If bugs are found, a fix pass is triggered using the compact
// retry prompt.
//
// Philosophy: only flag things that would actually break the code or cause
// it to not do what the user asked. No style nits, no preferences. False
// positives waste a fix-pass; false negatives let bugs through. We bias
// toward false negatives (only flag obvious bugs) to keep token cost down.
//
// Token cost: ~1.5K-2.5K per review (20b model). Only runs on standard and
// ultracode tiers, and only when output contains actual code.
//
// Env vars:
//   TRIDENT_TEST_AGENT_DISABLED=1   → turn the test agent off entirely

import { callOpenRouter, isOpenRouterConfigured, OPENROUTER_REVIEWER_MODEL } from './openrouter'

interface GroqServer {
  id: string
  name: string
  key: string
}

const GROQ_API = 'https://api.groq.com/openai/v1/chat/completions'
const TEST_MODEL = 'openai/gpt-oss-20b' // fallback if OpenRouter isn't configured

export type TestVerdict = 'pass' | 'fix-needed' | 'skipped' | 'no-code'

export interface TestIssue {
  severity: 'critical' | 'major' | 'minor'
  description: string
  line?: string
}

export interface TestResult {
  verdict: TestVerdict
  issues: TestIssue[]
  /** Short human-readable reason for the verdict (logged). */
  reason: string
}

/**
 * Decide whether the specialist's output is worth testing. Explanatory
 * responses, short snippets, and pure prose don't need a test pass.
 */
function shouldTest(content: string): { test: boolean; reason: string } {
  if (!content || content.length < 200) {
    return { test: false, reason: 'output too short to test' }
  }

  // Look for actual code: fenced blocks OR inline <script>/<style> OR
  // recognizable code patterns.
  const hasFencedCode = /```/.test(content)
  const hasInlineCode = /<(script|style)\b/i.test(content)
  const hasCodePatterns = /\b(function|class|def|void|public|private|var|let|const|using|#include|namespace)\b/.test(content)

  if (!hasFencedCode && !hasInlineCode && !hasCodePatterns) {
    return { test: false, reason: 'no code detected in output' }
  }

  return { test: true, reason: 'code detected' }
}

const TEST_ENGINEER_SYSTEM = `You are TridentTest, a senior QA engineer. You review code that TridentAI just produced. Your job is to find REAL bugs — not style, not preferences. If the code is correct, say so.

CHECK FOR (only real issues that would break the code or cause it to not do what the user asked):
1. Logic errors: off-by-one, wrong conditions, dead code paths, infinite loops, incorrect operators
2. Undefined variables, missing imports, missing dependencies, references to undeclared functions
3. Type mismatches, null/undefined access without checks, unsafe casts
4. Missing event handlers / unhandled errors / unhandled promise rejections
5. HTML: unclosed tags, mismatched tags, invalid attributes, broken IDs referenced by JS
6. JavaScript: references to undefined functions, syntax errors, missing closing braces/parens, addEventListener on null
7. C#: missing using statements, missing semicolons, scope errors, missing MonoBehaviour base
8. C++: missing #include, missing semicolons, scope errors, missing UCLASS/UPROPERTY where required
9. GLSL/HLSL: missing uniforms/varyings, type mismatches, missing main(), varying in/out mismatches
10. INTENT MISMATCH: the code doesn't actually do what the user's original request asked for

DO NOT FLAG (these are not bugs):
- Style preferences (variable naming, indentation, comment density)
- Performance optimizations (unless catastrophically bad)
- Missing features the user didn't ask for
- Cosmetic issues (color choices, spacing, typography)
- Things that "could be done better" but work correctly

OUTPUT FORMAT (mandatory, every time):
<test-result>
<verdict>pass</verdict>
<issues>
</issues>
</test-result>

OR if real bugs found:
<test-result>
<verdict>fix-needed</verdict>
<issues>
<issue severity="critical" line="approx-line-or-N/A">concise description of the bug and how to fix it</issue>
<issue severity="major" line="42">another bug</issue>
<issue severity="minor">a minor bug</issue>
</issues>
</test-result>

Be decisive. If the code works correctly and does what was asked, return "pass". Do not invent issues to seem thorough. An empty issues list with verdict "pass" is the correct response for clean code.`

// Used only at Ultra scale — a second, adversarial pass that tries to break
// the code rather than just checking correctness. Mirrors Tritos's edge-case
// playtest persona; gives Normal's top scale a genuinely deeper check, not
// just a bigger token budget.
const TEST_ENGINEER_ADVERSARIAL_SYSTEM = `You are TridentTest, but in adversarial mode. Assume the happy path already works — hunt for what breaks under careless or edge-case use.

TRY TO BREAK IT:
- Empty inputs, negative numbers, huge numbers, special characters, rapid repeated actions
- For games: mashing controls, moving into walls, triggering win/lose twice
- For UI: skipping form fields, resizing to extreme widths, tabbing through with keyboard only
- Race conditions: what if two things happen at once?

Only report things that would ACTUALLY break or crash — not contrived attacks, not security theater. If it holds up, return verdict "pass" with an empty issues list.

OUTPUT FORMAT: same <test-result> structure as before.`

/**
 * Extract the test result from the model's response. Looks for the
 * <test-result>...</test-result> block. Falls back to inferring the verdict
 * from the raw text if the model didn't follow the format.
 */
function extractTestResult(raw: string): { verdict: TestVerdict; issues: TestIssue[] } {
  const blockMatch = raw.match(/<test-result>\s*([\s\S]*?)\s*<\/test-result>/i)
  if (!blockMatch) {
    // Fallback: if the model said "pass" anywhere, treat as pass.
    const lower = raw.toLowerCase()
    if (lower.includes('verdict') && lower.includes('pass') && !lower.includes('fix-needed')) {
      return { verdict: 'pass', issues: [] }
    }
    // Otherwise treat as fix-needed with no specific issues — the model
    // didn't follow format but flagged something.
    return { verdict: 'fix-needed', issues: [{ severity: 'major', description: 'Test agent returned unparseable result; manual review recommended.' }] }
  }

  const block = blockMatch[1]
  const verdictMatch = block.match(/<verdict>\s*(pass|fix-needed)\s*<\/verdict>/i)
  const verdict: TestVerdict = verdictMatch && verdictMatch[1].toLowerCase() === 'fix-needed' ? 'fix-needed' : 'pass'

  const issues: TestIssue[] = []
  const issueMatches = block.matchAll(/<issue\s+severity="(critical|major|minor)"(?:\s+line="([^"]*)")?>([\s\S]*?)<\/issue>/gi)
  for (const m of issueMatches) {
    issues.push({
      severity: m[1] as TestIssue['severity'],
      line: m[2] || undefined,
      description: m[3].trim(),
    })
  }

  return { verdict, issues }
}

async function callTestAgent(
  servers: GroqServer[],
  systemPrompt: string,
  userMessage: string,
  generatedContent: string,
): Promise<string> {
  // Strip the pipeline markers before sending to the test agent — they're
  // not code, just metadata, and would confuse the reviewer.
  const cleanContent = generatedContent
    .replace(/<<TRIDENT_CONTEXT>>[\s\S]*?<<END_CONTEXT>>\n*/g, '')
    .replace(/<<TRIDENT_CHECK>>[\s\S]*?<<END_CHECK>>\n*/g, '')
    .trim()

  const userContent = `USER'S ORIGINAL REQUEST:\n"""\n${userMessage.slice(0, 2000)}\n"""\n\nTRIDENTAI'S GENERATED OUTPUT TO REVIEW:\n"""\n${cleanContent.slice(0, 8000)}\n"""\n\nReview the output for real bugs. Remember: only flag things that would actually break the code or cause it to not do what the user asked. If the code is correct and matches the user's intent, return verdict "pass".`

  // Primary path: OpenRouter, keeps Groq's budget free for the specialist.
  if (isOpenRouterConfigured()) {
    try {
      return await callOpenRouter(
        OPENROUTER_REVIEWER_MODEL,
        [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userContent },
        ],
        { temperature: 0.2, maxTokens: 800, topP: 0.8 },
      )
    } catch (e: unknown) {
      console.warn('[TridentTest] OpenRouter failed, falling back to Groq:', e instanceof Error ? e.message : e)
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
          model: TEST_MODEL,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userContent },
          ],
          temperature: 0.2,  // very low — we want a deterministic review
          max_tokens: 800,
          top_p: 0.8,
        }),
      })

      if (!res.ok) {
        const errText = await res.text().catch(() => res.statusText)
        throw new Error(`Groq test agent error: ${res.status} ${errText}`)
      }

      const data = await res.json()
      return data.choices?.[0]?.message?.content?.trim() || ''
    } catch (e: unknown) {
      lastError = e instanceof Error ? e.message : String(e)
      continue
    }
  }
  throw new Error(lastError || 'TridentTest: no backend available')
}

/**
 * Run the test agent on the specialist's output. Returns the verdict and
 * any issues found. If the test agent is disabled or the output has no
 * code, returns a "skipped" or "no-code" verdict without calling Groq.
 */
export async function testCode(
  userMessage: string,
  generatedContent: string,
  servers: GroqServer[],
  scale: 'draft' | 'standard' | 'extended' | 'ultracode' = 'standard',
): Promise<TestResult> {
  // Kill switch.
  if (process.env.TRIDENT_TEST_AGENT_DISABLED === '1') {
    return { verdict: 'skipped', issues: [], reason: 'disabled by env' }
  }

  const { test, reason: skipReason } = shouldTest(generatedContent)
  if (!test) {
    return { verdict: 'no-code', issues: [], reason: skipReason }
  }

  if (servers.length === 0 && !isOpenRouterConfigured()) {
    return { verdict: 'skipped', issues: [], reason: 'no servers configured' }
  }

  try {
    const raw = await callTestAgent(servers, TEST_ENGINEER_SYSTEM, userMessage, generatedContent)
    const { verdict, issues } = extractTestResult(raw)

    // Ultra scale: also run an adversarial pass and merge results — a
    // genuinely different lens (breaking it) vs the first pass (does it
    // work correctly), not a repeat of the same check.
    if (scale === 'ultracode') {
      try {
        const rawAdversarial = await callTestAgent(servers, TEST_ENGINEER_ADVERSARIAL_SYSTEM, userMessage, generatedContent)
        const adversarial = extractTestResult(rawAdversarial)
        const mergedIssues = [...issues, ...adversarial.issues]
        const mergedVerdict: TestVerdict = (verdict === 'fix-needed' || adversarial.verdict === 'fix-needed') ? 'fix-needed' : 'pass'
        console.log(`[TridentTest] ${mergedVerdict} (multi-pass, ${mergedIssues.length} issue${mergedIssues.length === 1 ? '' : 's'})`)
        return { verdict: mergedVerdict, issues: mergedIssues, reason: `${mergedVerdict} (multi-pass)` }
      } catch (e: unknown) {
        console.warn('[TridentTest] adversarial pass failed, using standard result only:', e instanceof Error ? e.message : e)
      }
    }

    console.log(`[TridentTest] ${verdict} (${issues.length} issue${issues.length === 1 ? '' : 's'})`)
    return {
      verdict,
      issues,
      reason: verdict,
    }
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e)
    console.warn(`[TridentTest] failed, skipping test. ${msg}`)
    return {
      verdict: 'skipped',
      issues: [],
      reason: `test failed: ${msg}`,
    }
  }
}

/**
 * Build the fix-pass user prompt that goes to the specialist when the test
 * agent found bugs. Lists each issue with severity and line (if available).
 */
export function buildTestFixPrompt(issues: TestIssue[]): string {
  const issueLines = issues.map((iss, i) => {
    const lineInfo = iss.line && iss.line !== 'N/A' ? ` (near line ${iss.line})` : ''
    return `${i + 1}. [${iss.severity.toUpperCase()}]${lineInfo} ${iss.description}`
  })

  return `QA REVIEW FOUND ${issues.length} BUG${issues.length === 1 ? '' : 'S'} IN YOUR PREVIOUS OUTPUT:

${issueLines.join('\n')}

Fix ALL listed bugs. Preserve everything that was correct. Apply the minimum change needed to fix each bug. Output the COMPLETE revised response with all pipeline markers (<<TRIDENT_CONTEXT>>, <<TRIDENT_CHECK>>) and all files intact.`
}
