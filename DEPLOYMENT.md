# Deploying TridentAI to Vercel

## What changed to make this Vercel-ready

**The most important fix:** the original `src/lib/ollama.ts` had 10 live Groq
API keys hardcoded directly in client-side code. Because that file was
imported by a browser component (`chat-view.tsx`), those keys would have been
bundled straight into the public JavaScript shipped to every visitor —
visible to anyone who opened devtools, and easy to scrape and abuse (running
up usage on your Groq account, or worse). This is a common issue in AI-generated
scaffolds since local dev servers make direct client calls "just work."

Fix applied:
- All Groq calls now happen in a new **server-only** route,
  `src/app/api/trident-chat/route.ts`, which reads keys from environment
  variables (never bundled to the client).
- `src/lib/ollama.ts` is now a thin client that POSTs to that route. Its
  public API (`sendChatGroq`, `sendChatOllama`, server/key preference
  helpers) is unchanged, so `chat-view.tsx` needed no edits.
- The pre-existing `src/app/api/chat/route.ts` (an unused secondary route)
  already read keys from `process.env` correctly and was left as-is.
- Removed a stale `tsconfig.tsbuildinfo` build cache and a dev-only preview
  origin (`*.space-z.ai`) from `next.config.ts` that had no purpose in
  production.

## 1. Push to a Git repo

Vercel deploys from GitHub, GitLab, or Bitbucket. Create a repo and push this
project (the included `.gitignore` already excludes `node_modules`, `.next`,
`.env*`, etc.).

## 2. Import into Vercel

1. [vercel.com/new](https://vercel.com/new) → import the repo.
2. Framework preset: Next.js (auto-detected). No build command changes needed.

## 3. Set environment variables

In **Project → Settings → Environment Variables**, add (see `.env.example`):

- `GROQ_SERVER_1_KEY` — required. Get a free key at [console.groq.com](https://console.groq.com).
- `GROQ_SERVER_2_KEY` … `GROQ_SERVER_10_KEY` — optional, for load balancing across multiple keys.

Apply them to Production (and Preview/Development if you want branch deploys
to work too), then redeploy.

## 4. Deploy

Click Deploy. Subsequent pushes to your default branch redeploy automatically.

## Notes

- The "Ollama" fallback tab in the app's connection settings talks to
  `http://localhost:11434` (or a URL the visitor enters) directly from their
  own browser — that's expected and not a secret-exposure issue, since it's
  the visitor's own machine/URL, not yours.
- The "Custom Key" tab lets a visitor supply their own personal Groq key,
  stored only in their browser's `localStorage` and sent straight to your
  `/api/trident-chat` route over HTTPS — it's never written to source or logs.
- If you don't intend to use it, you can delete the unused
  `src/app/api/chat/route.ts` demo route and its `GROQ_API_KEY` /
  `OPENROUTER_API_KEY` env vars.

## Latest fixes (v0.3)

Two issues were addressed:

### 1. "Your message is too long" error on every follow-up

**Root cause:** The client was sending the full last-6 messages of chat
history to the server, and the server forwarded them to Groq verbatim. After
just one or two code-heavy turns (a 600-line HTML file is ~30 KB), the
combined system prompt + history + new message exceeded Groq's free-tier
per-minute token cap, returning a 413 / `context_length_exceeded` error that
the app surfaced as "Your message is too long" — even if the user's actual
message was tiny.

**Fix:**
- **Client (`chat-view.tsx`):** now sends at most the last 4 messages, each
  truncated to 6,000 chars (head + tail preserved).
- **Server (`trident-chat/route.ts`):** new `buildBudgetedMessages()` helper
  enforces a hard 16K-token / ~51 KB cap on the total prompt. If history
  still pushes it over, the oldest entry is shrunk first; if that's not
  enough, history is dropped entirely and only system + user message is
  sent. As a final safety net, on a `context_length` error the server
  retries the SAME server with NO history before giving up.
- Error messages now distinguish between "conversation too long" (suggests
  starting a new chat) vs. rate limits vs. auth issues.

### 2. Preview pane showing raw code instead of a rendered preview

**Root cause:** When the user asked for something visual like "make a game
menu," the conductor routed the task to `game_coder` (whose specialty is
Unity C#), so the AI returned a `MenuManager.cs` file. C# files can't be
rendered in a browser, so the preview fell through to a plain-text code
viewer that looked broken.

**Fix:**
- **Routing:** added a fast keyword-based pre-router that catches visual
  requests (`menu`, `HUD`, `UI`, `button`, `popup`, `dashboard`, etc.) and
  sends them to `ui_2d` instead of `game_coder`, even before the conductor
  model is consulted. Engine-specific keywords (`Unity`, `C#`, `physics`,
  etc.) still go to `game_coder`.
- **System prompts:** all three tiers (Draft / Standard / UltraCode) now
  instruct the model to default to a single self-contained `index.html`
  file with inline `<style>` and `<script>` whenever the request is visual,
  and to only produce C#/C++/Python when the user explicitly names an
  engine or language.
- **Agent expertise:** `game_coder` and `3d_graphics` now also ask for a
  small companion `index.html` whenever they emit engine-specific code, so
  the preview pane is never empty.
- **Non-web preview UI:** when the AI does return a non-web file (C#, Python,
  etc.), the preview pane now shows a polished GitHub-style code viewer
  with line numbers, syntax highlighting, a file header showing language &
  line count, a "Copy code" button, and a clear banner explaining why the
  file can't be rendered in the browser.
- **"Generate Web Preview" button:** when an assistant message contains
  only non-web files, a new blue button appears under it. Clicking it
  sends a follow-up prompt asking the AI to also produce a single
  self-contained `index.html` that visually demonstrates what the code
  does — so the user can always get a previewable version.
