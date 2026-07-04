'use client'

import { useRef, useEffect, useState, FormEvent, KeyboardEvent, useMemo } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { Badge } from '@/components/ui/badge'
import { ScrollArea } from '@/components/ui/scroll-area'
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from '@/components/ui/sheet'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Separator } from '@/components/ui/separator'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import Image from 'next/image'
import { useAppStore, AGENTS, GROQ_AGENTS, Message, formatTokens, NormalScale, TritosScale, getNormalScaleLabel, getTritosScaleLabel } from '@/lib/store'
import { sendChatGroq, sendChatOllama, getGroqKey, setGroqKey, getOllamaUrl, setOllamaUrl, GROQ_SERVERS, getActiveServer, setActiveServer, type GroqServer } from '@/lib/ollama'
import {
  Send,
  Menu,
  Plus,
  MessageSquare,
  ChevronLeft,
  Code, Layers, Cpu, Shield, Search,
  Settings,
  Download,
  Copy,
  Check,
  Eye,
  EyeOff,
  FileCode,
  Sparkles,
  Play,
} from 'lucide-react'
import ReactMarkdown from 'react-markdown'
import JSZip from 'jszip'

// ─── File extraction from markdown ───────────────────────────────────────────

interface ExtractedFile {
  name: string
  code: string
  lang: string
  // True when the response was cut off (e.g. hit the token limit) before the
  // closing ``` fence arrived, so this file's code may be incomplete.
  truncated?: boolean
}

function extractFiles(markdown: string): ExtractedFile[] {
  // Defensive cleanup: some models occasionally leak raw reasoning/channel
  // markup into the visible content (e.g. Harmony-format tokens or <think>
  // blocks). Strip anything like that before parsing for code blocks.
  const cleaned = markdown
    .replace(/<\|channel\|>[\s\S]*?<\|message\|>/g, '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<\|start\|>|<\|end\|>/g, '')

  const files: ExtractedFile[] = []
  const lines = cleaned.split('\n')
  let currentFile: ExtractedFile | null = null
  let inCodeBlock = false
  let codeLines: string[] = []
  const usedNames = new Set<string>()

  const extForLang: Record<string, string> = {
    html: 'index.html', htm: 'index.html',
    css: 'style.css',
    javascript: 'script.js', js: 'script.js',
    typescript: 'script.ts', ts: 'script.ts',
    jsx: 'component.jsx', tsx: 'component.tsx',
    python: 'main.py', py: 'main.py',
    csharp: 'Script.cs', cs: 'Script.cs',
    cpp: 'main.cpp', 'c++': 'main.cpp', c: 'main.c',
    glsl: 'shader.glsl', frag: 'shader.frag', vert: 'shader.vert', hlsl: 'shader.hlsl',
    json: 'data.json',
  }

  function uniqueName(base: string): string {
    if (!usedNames.has(base)) { usedNames.add(base); return base }
    const dot = base.lastIndexOf('.')
    const stem = dot > -1 ? base.slice(0, dot) : base
    const ext = dot > -1 ? base.slice(dot) : ''
    let n = 2
    while (usedNames.has(`${stem}${n}${ext}`)) n++
    const name = `${stem}${n}${ext}`
    usedNames.add(name)
    return name
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]

    // Accept "**Name.ext**", "**Name.ext**:", "File: **Name.ext**", etc.
    // Require no whitespace in the name so bolded prose like "**version 1.0**"
    // doesn't get mistaken for a filename.
    const fileMatch = line.match(/\*\*([^\s*]+\.\w+)\*\*/)
    if (fileMatch && !inCodeBlock) {
      currentFile = { name: fileMatch[1].trim(), code: '', lang: '' }
      continue
    }

    if (line.startsWith('```')) {
      if (inCodeBlock) {
        const lang = currentFile?.lang || ''
        const name = currentFile?.name || uniqueName(extForLang[lang.toLowerCase()] || 'file.txt')
        usedNames.add(name)
        files.push({ name, code: codeLines.join('\n'), lang })
        currentFile = null
        codeLines = []
        inCodeBlock = false
      } else {
        inCodeBlock = true
        const langMatch = line.match(/^```(\w+)/)
        if (langMatch) {
          if (currentFile) currentFile.lang = langMatch[1]
          else currentFile = { name: '', code: '', lang: langMatch[1] }
        }
      }
      continue
    }

    if (inCodeBlock) {
      codeLines.push(line)
    }
  }

  // The response may have been cut off (e.g. hit the token limit) before the
  // closing ``` fence arrived. Previously this meant the file was silently
  // dropped — no Preview, no Download, no Preview All — even though most of
  // the code was actually generated. Instead, surface it as a file marked
  // "truncated" so the user can still see/use/download what was produced.
  if (inCodeBlock && codeLines.some(l => l.trim().length > 0)) {
    const lang = currentFile?.lang || ''
    const name = currentFile?.name || uniqueName(extForLang[lang.toLowerCase()] || 'file.txt')
    usedNames.add(name)
    files.push({ name, code: codeLines.join('\n'), lang, truncated: true })
  }

  return files
}

async function downloadFilesAsZip(files: ExtractedFile[]) {
  const zip = new JSZip()
  for (const file of files) {
    zip.file(file.name, file.code)
  }
  const blob = await zip.generateAsync({ type: 'blob' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = 'trident-files.zip'
  a.click()
  URL.revokeObjectURL(url)
}

// ─── Agent avatar ──────────────────────────────────────────────────────────

function AgentAvatar({ size = 'sm', useTritos = false }: { size?: 'sm' | 'md', useTritos?: boolean }) {
  const dim = size === 'md' ? 44 : 38
  const src = useTritos ? '/tritos-icon.png' : '/agent-avatar.png'
  return (
    <Image
      src={src}
      alt={useTritos ? 'Tritos' : 'Agent'}
      width={dim}
      height={dim}
      quality={100}
      className={`${size === 'md' ? 'w-11 h-11' : 'w-[38px] h-[38px]'} rounded-[12px] object-cover ring-1 ${useTritos ? 'ring-amber-400/40' : 'ring-white/[0.08]'}`}
    />
  )
}

// ─── Typing indicator ────────────────────────────────────────────────────────

function TypingIndicator({ agent, useTritos = false }: { agent: string, useTritos?: boolean }) {
  return (
    <motion.div
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: -8 }}
      className="flex items-center gap-3 px-4 py-3"
    >
      <div className="shrink-0">
        <AgentAvatar useTritos={useTritos} />
      </div>
      <div className="flex items-center gap-1 px-3 py-2 rounded-lg bg-white/[0.03]">
        <div className="typing-dot w-1.5 h-1.5 rounded-full bg-neutral-500" />
        <div className="typing-dot w-1.5 h-1.5 rounded-full bg-neutral-500" />
        <div className="typing-dot w-1.5 h-1.5 rounded-full bg-neutral-500" />
      </div>
    </motion.div>
  )
}

// ─── File preview dialog ────────────────────────────────────────────────────

function buildPreviewHtml(file: ExtractedFile): string {
  const name = file.name.toLowerCase()
  // Already HTML — use as-is
  if (name.endsWith('.html') || name.endsWith('.htm') || file.lang === 'html') {
    return file.code
  }
  // JavaScript — wrap in an executable HTML page. Many AI-generated games
  // assume a <canvas id="gameCanvas"> already exists on the page (since
  // that's the convention this app's prompts encourage) — if we don't
  // provide one, getElementById returns null and the whole script throws
  // immediately, leaving a blank page with no visible clue why. We add a
  // default canvas AND surface any runtime error on-screen instead of
  // failing silently.
  if (name.endsWith('.js') || name.endsWith('.jsx') || name.endsWith('.ts') || name.endsWith('.tsx') || file.lang === 'javascript' || file.lang === 'typescript') {
    return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><style>
*{margin:0;padding:0;box-sizing:border-box}
body{background:#111;color:#eee;font-family:system-ui,sans-serif;overflow:hidden;height:100vh}
canvas{display:block;margin:0 auto;background:#000;max-width:100%;max-height:100vh}
#trident-err{display:none;position:fixed;inset:0;padding:20px;background:#1a0000;color:#ff8a8a;font-family:ui-monospace,Consolas,monospace;font-size:12px;white-space:pre-wrap;overflow:auto;z-index:9999}
</style></head>
<body>
<canvas id="gameCanvas" width="960" height="540"></canvas>
<div id="trident-err"></div>
<script>
window.onerror = function(msg, src, line, col) {
  var el = document.getElementById('trident-err');
  el.style.display = 'block';
  el.textContent = 'Preview error: ' + msg + '\\n(line ' + line + ', col ' + col + ')\\n\\nThis usually means the code expects something the standalone preview doesn\\'t provide (e.g. a specific element id, an asset file, or another script it depends on). Ask the AI to fix or explain this error.';
  return true;
};
<\/script>
<script>${file.code}<\/script>
</body></html>`
  }
  // CSS — wrap in a preview page
  if (name.endsWith('.css') || file.lang === 'css') {
    return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><style>${file.code}
body{margin:20px;font-family:system-ui,sans-serif;background:#111;color:#eee}
h1{font-size:1.5rem;margin-bottom:1rem}.box{width:200px;height:200px;background:#333;border-radius:8px;margin:1rem 0}
.btn{padding:10px 24px;border:none;border-radius:6px;background:#0070f3;color:#fff;cursor:pointer;font-size:14px;margin:8px 4px}
.card{padding:20px;background:#1a1a1a;border-radius:8px;border:1px solid #333;max-width:400px}
</style></head>
<body><h1>CSS Preview</h1><div class="box"></div><button class="btn">Button</button><div class="card"><h2>Card Title</h2><p>Sample card content</p></div></body></html>`
  }
  // GLSL/HLSL shaders — render with WebGL
  if (name.endsWith('.glsl') || name.endsWith('.hlsl') || name.endsWith('.vert') || name.endsWith('.frag') || name.endsWith('.shader') || file.lang?.includes('glsl') || file.lang?.includes('hlsl')) {
    return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><style>*{margin:0;padding:0}body{overflow:hidden}canvas{display:block;width:100vw;height:100vh}</style></head>
<body><canvas id="c"></canvas>
<script>
const gl=document.getElementById('c').getContext('webgl');
if(!gl){document.body.innerHTML='<p style="color:#fff;padding:20px">WebGL not supported</p>';throw''}
const vs=\`attribute vec2 p;void main(){gl_Position=vec4(p,0,1);}\`;
let fs=${JSON.stringify(file.code)};
// Strip #version if present for WebGL compatibility
fs=fs.replace(/#version\\s+\\d+\\s*\\n/g,'');
// If it looks like a fragment shader, use it directly
if(fs.includes('gl_FragColor')||fs.includes('out vec4')){
const vshader=gl.createShader(gl.VERTEX_SHADER);gl.shaderSource(vshader,vs);gl.compileShader(vshader);
const fshader=gl.createShader(gl.FRAGMENT_SHADER);gl.shaderSource(fshader,fs);gl.compileShader(fshader);
const prog=gl.createProgram();gl.attachShader(prog,vshader);gl.attachShader(prog,fshader);gl.linkProgram(prog);gl.useProgram(prog);
const buf=gl.createBuffer();gl.bindBuffer(gl.ARRAY_BUFFER,buf);gl.bufferData(gl.ARRAY_BUFFER,new Float32Array([-1,-1,1,-1,-1,1,1,1]),gl.STATIC_DRAW);
const p=gl.getAttribLocation(prog,'p');gl.enableVertexAttribArray(p);gl.vertexAttribPointer(p,2,gl.FLOAT,false,0,0);
const uTime=gl.getUniformLocation(prog,'uTime');const uRes=gl.getUniformLocation(prog,'uResolution');
function loop(t){gl.viewport(0,0,innerWidth,innerHeight);if(uTime)gl.uniform1f(uTime,t/1000);if(uRes)gl.uniform2f(uRes,innerWidth,innerHeight);gl.drawArrays(gl.TRIANGLE_STRIP,0,4);requestAnimationFrame(loop)}
requestAnimationFrame(loop);
}else{document.body.innerHTML='<pre style="color:#aaa;padding:20px;white-space:pre-wrap">'+${JSON.stringify(file.code)}+'</pre>'}
<\/script></body></html>`
  }
  // Python / C# / C++ / other — show a styled, syntax-highlighted code viewer
  // with a header explaining why this file can't be rendered in the browser,
  // and a "Copy code" button + line numbers.
  const safeCode = file.code
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')

  // Very small, dependency-free syntax highlighter: highlights keywords,
  // strings, comments, and numbers for C-family / Python. Output is escaped
  // first, then we wrap matches in <span> tags. We use placeholder tokens
  // to avoid double-highlighting inside strings/comments.
  const KEYWORDS = [
    'using','namespace','public','private','protected','internal','class','struct','interface','enum',
    'void','int','float','double','bool','string','var','let','const','static','readonly','override',
    'virtual','abstract','sealed','async','await','return','if','else','for','foreach','while','do',
    'switch','case','break','continue','new','this','base','null','true','false','in','out','ref',
    'def','import','from','as','with','lambda','None','True','False','elif','print','self','include',
    'define','template','typename','auto','constexpr','nullptr','unsigned','char','short','long',
  ]
  function highlight(src: string): string {
    // Step 1: pull out strings, comments, and numbers into placeholders so
    // keywords inside them aren't accidentally highlighted.
    const stash: string[] = []
    const place = (html: string) => { stash.push(html); return `\u0001${stash.length - 1}\u0002` }

    // Line comments (// ...) and (# ...) — also /* */ block comments.
    src = src.replace(/(\/\/[^\n]*|#[^\n]*)/g, m => place(`<span class="c-com">${m}</span>`))
    src = src.replace(/(\/\*[\s\S]*?\*\/)/g, m => place(`<span class="c-com">${m}</span>`))
    // Strings ("..." '...' `...`)
    src = src.replace(/("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)/g,
      m => place(`<span class="c-str">${m}</span>`))
    // Numbers
    src = src.replace(/\b(\d+\.?\d*[fFdDmM]?)\b/g, m => place(`<span class="c-num">${m}</span>`))
    // Keywords
    const kwRe = new RegExp(`\\b(${KEYWORDS.join('|')})\\b`, 'g')
    src = src.replace(kwRe, '<span class="c-kw">$1</span>')
    // Restore placeholders
    src = src.replace(/\u0001(\d+)\u0002/g, (_, i) => stash[Number(i)])
    return src
  }

  const highlighted = highlight(safeCode)
  // Add line numbers
  const lines = highlighted.split('\n')
  const numbered = lines
    .map((ln, i) => `<div class="ln"><span class="ln-no">${i + 1}</span><span class="ln-code">${ln || '&nbsp;'}</span></div>`)
    .join('')

  const langLabel = (() => {
    if (name.endsWith('.cs')) return 'C# · Unity / .NET'
    if (name.endsWith('.cpp') || name.endsWith('.cc') || name.endsWith('.cxx')) return 'C++'
    if (name.endsWith('.c')) return 'C'
    if (name.endsWith('.h') || name.endsWith('.hpp')) return 'Header'
    if (name.endsWith('.py')) return 'Python'
    if (name.endsWith('.java')) return 'Java'
    if (name.endsWith('.go')) return 'Go'
    if (name.endsWith('.rs')) return 'Rust'
    if (name.endsWith('.lua')) return 'Lua'
    if (name.endsWith('.gd')) return 'GDScript · Godot'
    return file.lang || 'Code'
  })()

  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><style>
*{margin:0;padding:0;box-sizing:border-box}
body{background:#0d1117;color:#c9d1d9;font-family:'SF Mono',ui-monospace,Consolas,Menlo,monospace;height:100vh;overflow:hidden;display:flex;flex-direction:column}
.hd{padding:14px 20px;background:linear-gradient(180deg,#161b22 0%,#0d1117 100%);border-bottom:1px solid #21262d;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-shrink:0}
.hd-l{display:flex;align-items:center;gap:10px;min-width:0}
.hd-ic{width:28px;height:28px;border-radius:6px;background:linear-gradient(135deg,#1f6feb 0%,#8957e5 100%);display:flex;align-items:center;justify-content:center;color:#fff;font-size:14px;font-weight:700;flex-shrink:0}
.hd-t{min-width:0}
.hd-n{color:#58a6ff;font-size:14px;font-weight:600;font-family:ui-monospace,Consolas,monospace;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.hd-l2{color:#8b949e;font-size:11px;margin-top:2px}
.hd-b{padding:6px 12px;border-radius:6px;background:#21262d;border:1px solid #30363d;color:#c9d1d9;font-size:12px;cursor:pointer;font-family:inherit;flex-shrink:0;transition:all .15s}
.hd-b:hover{background:#30363d;border-color:#8b949e}
.note{padding:10px 20px;background:#161b22;border-bottom:1px solid #21262d;color:#8b949e;font-size:12px;display:flex;align-items:center;gap:8px;flex-shrink:0}
.note-ic{color:#d29922}
.code-wrap{flex:1;overflow:auto;padding:12px 0}
.ln{display:flex;align-items:flex-start}
.ln-no{width:48px;flex-shrink:0;text-align:right;padding:0 12px;color:#484f58;user-select:none;font-size:12px;line-height:1.6}
.ln-code{flex:1;padding-right:20px;white-space:pre;font-size:12px;line-height:1.6}
.c-kw{color:#ff7b72}
.c-str{color:#a5d6ff}
.c-com{color:#8b949e;font-style:italic}
.c-num{color:#79c0ff}
::-webkit-scrollbar{width:10px;height:10px}
::-webkit-scrollbar-track{background:#0d1117}
::-webkit-scrollbar-thumb{background:#30363d;border-radius:5px}
::-webkit-scrollbar-thumb:hover{background:#484f58}
</style></head>
<body>
<div class="hd">
  <div class="hd-l">
    <div class="hd-ic">&lt;/&gt;</div>
    <div class="hd-t">
      <div class="hd-n">${file.name}</div>
      <div class="hd-l2">${langLabel} · ${file.code.split('\n').length} lines</div>
    </div>
  </div>
  <button class="hd-b" onclick="navigator.clipboard&&navigator.clipboard.writeText(document.getElementById('raw').textContent)">Copy code</button>
</div>
<div class="note"><span class="note-ic">⚠</span><span>This file type runs inside a game engine (Unity / Unreal / Godot) — the browser can't execute it. Copy the code into your project, or ask the AI to also generate a web-previewable <strong>index.html</strong> version.</span></div>
<div class="code-wrap">${numbered}</div>
<pre id="raw" style="display:none">${safeCode}</pre>
</body></html>`
}

function FilePreviewDialog({ file, open, onOpenChange }: { file: ExtractedFile | null; open: boolean; onOpenChange: (v: boolean) => void }) {
  const iframeSrc = useMemo(() => {
    if (!file) return ''
    const html = buildPreviewHtml(file)
    return URL.createObjectURL(new Blob([html], { type: 'text/html' }))
  }, [file])

  useEffect(() => {
    return () => { if (iframeSrc) URL.revokeObjectURL(iframeSrc) }
  }, [iframeSrc])

  if (!file) return null

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-5xl w-[95vw] h-[85vh] p-0 flex flex-col bg-[#0a0a0a] border-white/[0.06]">
        <DialogHeader className="flex flex-row items-center justify-between p-3 pb-0 shrink-0">
          <DialogTitle className="text-sm font-medium flex items-center gap-2">
            <FileCode className="w-4 h-4 text-neutral-400" />
            {file.name}
          </DialogTitle>
        </DialogHeader>
        <div className="flex-1 mt-2 mx-3 mb-3 rounded-lg border border-white/[0.06] overflow-hidden bg-white">
          <iframe
            src={iframeSrc}
            className="w-full h-full border-0"
            title={`Preview of ${file.name}`}
          />
        </div>
      </DialogContent>
    </Dialog>
  )
}

// ─── Combined preview for all files ─────────────────────────────────────────

function buildCombinedPreviewHtml(files: ExtractedFile[]): string {
  if (files.length === 0) return '<html><body><p style="color:#999;padding:20px">No files to preview</p></body></html>'
  if (files.length === 1) return buildPreviewHtml(files[0])

  // Separate files by type
  const htmlFiles = files.filter(f => f.name.toLowerCase().endsWith('.html') || f.name.toLowerCase().endsWith('.htm') || f.lang === 'html')
  const cssFiles = files.filter(f => f.name.toLowerCase().endsWith('.css') || f.lang === 'css')
  const jsFiles = files.filter(f =>
    f.name.toLowerCase().endsWith('.js') ||
    f.name.toLowerCase().endsWith('.jsx') ||
    f.name.toLowerCase().endsWith('.ts') ||
    f.name.toLowerCase().endsWith('.tsx') ||
    f.lang === 'javascript' ||
    f.lang === 'typescript'
  )
  const otherFiles = files.filter(f => !htmlFiles.includes(f) && !cssFiles.includes(f) && !jsFiles.includes(f))

  // If we have an HTML file, inject CSS and JS into it
  if (htmlFiles.length > 0) {
    let html = htmlFiles[0].code

    // Inject CSS into <head> or before </body>
    if (cssFiles.length > 0) {
      const cssContent = cssFiles.map(f => `/* ${f.name} */\n${f.code}`).join('\n\n')
      const cssTag = `<style>\n${cssContent}\n</style>`
      if (html.includes('</head>')) {
        html = html.replace('</head>', `${cssTag}\n</head>`)
      } else if (html.includes('</body>')) {
        html = html.replace('</body>', `${cssTag}\n</body>`)
      } else {
        html = cssTag + '\n' + html
      }
    }

    // Inject JS before </body>
    if (jsFiles.length > 0) {
      // Filter out JS files that are already embedded in the HTML (check by looking for script tags)
      const jsToInject = jsFiles.filter(jf => {
        // Skip if this JS code is already inside a <script> tag in the HTML
        const snippet = jf.code.substring(0, 80).replace(/\s+/g, '')
        const htmlStripped = html.replace(/\s+/g, '')
        return !htmlStripped.includes(snippet)
      })

      if (jsToInject.length > 0) {
        const jsContent = jsToInject.map(f => `// ${f.name}\n${f.code}`).join('\n\n')
        const jsTag = `<script>\n${jsContent}\n<\/script>`
        if (html.includes('</body>')) {
          html = html.replace('</body>', `${jsTag}\n</body>`)
        } else {
          html += '\n' + jsTag
        }
      }
    }

    return html
  }

  // No HTML file — build a combined page from CSS + JS
  const cssBlock = cssFiles.length > 0
    ? `<style>\n${cssFiles.map(f => `/* ${f.name} */\n${f.code}`).join('\n\n')}\n</style>`
    : ''
  const jsBlock = jsFiles.length > 0
    ? `<script>\n${jsFiles.map(f => `// ${f.name}\n${f.code}`).join('\n\n')}\n<\/script>`
    : ''

  // If there are shader/other files, show them as a reference panel
  let extraInfo = ''
  if (otherFiles.length > 0) {
    const listed = otherFiles.map(f =>
      `<details><summary style="cursor:pointer;color:#58a6ff;font-size:13px;margin:8px 0">${f.name}</summary><pre style="background:#161b22;padding:12px;border-radius:6px;overflow-x:auto;font-size:12px;color:#c9d1d9;margin-top:4px">${f.code.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')}</pre></details>`
    ).join('\n')
    extraInfo = `<div style="margin-top:16px;padding:16px;background:#0d1117;border-radius:8px;border:1px solid #21262d"><h3 style="color:#8b949e;font-size:12px;margin:0 0 8px">Additional files (${otherFiles.length})</h3>${listed}</div>`
  }

  // Same reasoning as the single-file JS wrapper: game scripts often assume
  // a <canvas id="gameCanvas"> already exists, and errors should be visible
  // instead of leaving a silent blank page.
  const errorHandlerScript = jsFiles.length > 0
    ? `<script>
window.onerror = function(msg, src, line, col) {
  var el = document.getElementById('trident-err');
  if (el) { el.style.display = 'block'; el.textContent = 'Preview error: ' + msg + ' (line ' + line + ', col ' + col + ')\\n\\nThis usually means the code expects something the combined preview doesn\\'t provide (e.g. a missing element id or asset). Ask the AI to fix or explain this error.'; }
  return true;
};
<\/script>`
    : ''

  return `<!DOCTYPE html>
<html><head><meta charset="utf-8">
${cssBlock}
<style>canvas{display:block;margin:0 auto;background:#000;max-width:100%}#trident-err{display:none;position:fixed;inset:0;padding:20px;background:#1a0000;color:#ff8a8a;font-family:ui-monospace,Consolas,monospace;font-size:12px;white-space:pre-wrap;overflow:auto;z-index:9999}</style>
</head>
<body style="margin:0;background:#111;color:#eee;font-family:system-ui,sans-serif">
${jsFiles.length > 0 ? '<canvas id="gameCanvas" width="960" height="540"></canvas><div id="trident-err"></div>' : ''}
${errorHandlerScript}
${jsBlock}
${extraInfo}
</body></html>`
}

function PreviewAllDialog({ files, open, onOpenChange }: { files: ExtractedFile[]; open: boolean; onOpenChange: (v: boolean) => void }) {
  const iframeSrc = useMemo(() => {
    if (files.length === 0) return ''
    const html = buildCombinedPreviewHtml(files)
    return URL.createObjectURL(new Blob([html], { type: 'text/html' }))
  }, [files])

  useEffect(() => {
    return () => { if (iframeSrc) URL.revokeObjectURL(iframeSrc) }
  }, [iframeSrc])

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-6xl w-[97vw] h-[92vh] p-0 flex flex-col bg-[#0a0a0a] border-white/[0.06]">
        <DialogHeader className="flex flex-row items-center justify-between p-3 pb-0 shrink-0">
          <DialogTitle className="text-sm font-medium flex items-center gap-2">
            <Layers className="w-4 h-4 text-blue-400" />
            Preview All
            <span className="text-neutral-600 font-normal ml-1">{files.length} file{files.length !== 1 ? 's' : ''} combined</span>
          </DialogTitle>
        </DialogHeader>
        <div className="flex-1 mt-2 mx-3 mb-3 rounded-lg border border-white/[0.06] overflow-hidden bg-white">
          <iframe
            src={iframeSrc}
            className="w-full h-full border-0"
            title="Combined preview of all files"
          />
        </div>
      </DialogContent>
    </Dialog>
  )
}

// ─── Chat message ────────────────────────────────────────────────────────────

// Returns true if a file can be rendered live in the browser preview iframe.
function isWebPreviewable(file: ExtractedFile): boolean {
  const n = file.name.toLowerCase()
  return (
    n.endsWith('.html') ||
    n.endsWith('.htm') ||
    n.endsWith('.css') ||
    n.endsWith('.js') ||
    n.endsWith('.jsx') ||
    n.endsWith('.ts') ||
    n.endsWith('.tsx') ||
    n.endsWith('.glsl') ||
    n.endsWith('.hlsl') ||
    n.endsWith('.vert') ||
    n.endsWith('.frag') ||
    n.endsWith('.shader') ||
    file.lang === 'html' ||
    file.lang === 'css' ||
    file.lang === 'javascript' ||
    file.lang === 'typescript' ||
    (file.lang ?? '').includes('glsl') ||
    (file.lang ?? '').includes('hlsl')
  )
}

function ChatMessage({ message, onFollowUp, onSwitchModel }: { message: Message; onFollowUp?: (prompt: string) => void; onSwitchModel?: (originalText: string) => void }) {
  const isUser = message.role === 'user'
  const isTritosMessage = !!message.tritosMode
  const agentInfo = message.agent ? (GROQ_AGENTS.find((a) => a.key === message.agent) || AGENTS.find((a) => a.key === message.agent)) : null
  const [showRaw, setShowRaw] = useState(false)
  const [copied, setCopied] = useState(false)
  const [previewFile, setPreviewFile] = useState<ExtractedFile | null>(null)
  const [previewOpen, setPreviewOpen] = useState(false)

  const files = useMemo(() => !isUser ? extractFiles(message.content) : [], [message.content, isUser])
  // If we have files but NONE of them are previewable in-browser, show a
  // "Generate Web Preview" button so the user can ask the AI to also produce
  // an HTML version they can actually see.
  const hasOnlyNonWebFiles = files.length > 0 && !files.some(isWebPreviewable)

  const handlePreview = (file: ExtractedFile) => {
    setPreviewFile(file)
    setPreviewOpen(true)
  }

  const handleCopy = () => {
    navigator.clipboard.writeText(message.content)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  const handleWebPreview = () => {
    if (!onFollowUp) return
    onFollowUp('Now also generate a single self-contained **index.html** file (with inline <style> and <script>) that visually demonstrates / previews the code above. Make it look polished and interactive so I can see what it does in the browser.')
  }

  if (message.needsModelSwitch) {
    return (
      <motion.div
        initial={{ opacity: 0, y: 6 }}
        animate={{ opacity: 1, y: 0 }}
        className="flex gap-3 px-4 py-2.5"
      >
        <div className="shrink-0 mt-0.5">
          <AgentAvatar useTritos={message.modelTrack === 'tritos'} />
        </div>
        <div className="flex-1 min-w-0 max-w-xl">
          <div className="px-3 py-2.5 rounded-lg bg-amber-500/10 border border-amber-500/30 flex flex-col gap-2">
            <div className="flex items-center gap-2 text-amber-300 text-[13px] font-medium">
              <span>⚠️</span>
              <span>{message.content}</span>
            </div>
            {message.canSwitchToOpenRouter ? (
              <div className="flex items-center gap-2">
                <button
                  onClick={() => onSwitchModel?.(message.originalUserText || '')}
                  className="px-3 py-1.5 rounded-md bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 text-xs font-medium transition-colors"
                >
                  Switch to backup model & retry
                </button>
                <span className="text-[11px] text-amber-300/60">Uses OpenRouter instead of Groq for this reply</span>
              </div>
            ) : (
              <span className="text-[11px] text-amber-300/60">No backup model is configured — please wait a minute and try again.</span>
            )}
          </div>
        </div>
      </motion.div>
    )
  }

  return (
    <motion.div
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      className="flex gap-3 px-4 py-2.5"
    >
      {!isUser && (
        <div className="shrink-0 mt-0.5">
          <AgentAvatar useTritos={isTritosMessage} />
        </div>
      )}
      <div className={`flex-1 min-w-0 ${isUser ? 'flex justify-end' : ''}`}>
        {!isUser && agentInfo && (
          <div className="flex items-center gap-2 mb-1">
            <span className="text-xs font-medium text-neutral-300">{agentInfo.name}</span>
          </div>
        )}
        <div className={isUser ? 'max-w-[80%]' : 'max-w-none'}>
          {isUser ? (
            <p className="text-sm text-neutral-200 whitespace-pre-wrap leading-relaxed">{message.content}</p>
          ) : showRaw ? (
            <pre className="text-xs text-neutral-400 whitespace-pre-wrap bg-white/[0.02] p-3 rounded-lg border border-white/[0.06] max-h-96 overflow-auto">{message.content}</pre>
          ) : (
            <div className="prose prose-sm prose-invert max-w-none text-neutral-300 [&_pre]:bg-white/[0.03] [&_pre]:border [&_pre]:border-white/[0.06] [&_pre]:rounded-lg [&_pre]:p-3 [&_pre]:overflow-x-auto [&_code]:text-xs [&_code]:font-mono [&_p]:leading-relaxed [&_h2]:text-base [&_h2]:font-semibold [&_h2]:text-neutral-200 [&_h3]:text-sm [&_h3]:font-medium [&_h3]:text-neutral-300 [&_strong]:text-neutral-200">
              <ReactMarkdown
                components={{
                  pre: ({ children }) => <pre>{children}</pre>,
                  code: ({ children, className }) => {
                    const isInline = !className
                    return isInline ? (
                      <code className="bg-white/[0.04] px-1.5 py-0.5 rounded text-xs font-mono text-neutral-300">{children}</code>
                    ) : (
                      <code>{children}</code>
                    )
                  },
                }}
              >
                {message.content}
              </ReactMarkdown>
            </div>
          )}
        </div>
        {!isUser && (
          <div className="mt-2">
            {files.length > 0 && (
              <div className="flex flex-wrap gap-1.5 mb-1.5">
                {files.map((file, i) => (
                  <div
                    key={i}
                    className={`flex items-center gap-1.5 px-2 py-1 rounded-md bg-white/[0.03] border text-neutral-400 ${file.truncated ? 'border-amber-500/30' : 'border-white/[0.06]'}`}
                    title={file.truncated ? 'Response was cut off before this file finished generating — code may be incomplete' : undefined}
                  >
                    <FileCode className="w-3 h-3 shrink-0" />
                    <span className="text-[10px] font-mono truncate max-w-[140px]">{file.name}</span>
                    {file.truncated && (
                      <span className="text-[9px] text-amber-400/90 font-medium shrink-0">cut off</span>
                    )}
                    <button
                      onClick={() => handlePreview(file)}
                      className="text-[10px] text-blue-400 hover:text-blue-300 transition-colors ml-0.5 shrink-0"
                    >
                      Preview
                    </button>
                    {file.truncated && onFollowUp && (
                      <button
                        onClick={() => onFollowUp(`The **${file.name}** file got cut off before it finished. Please continue it from exactly where it left off — output only the remaining code needed to complete that same file, in a single code block.`)}
                        className="text-[10px] text-amber-400 hover:text-amber-300 transition-colors ml-0.5 shrink-0"
                      >
                        Continue
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
            <div className="flex items-center gap-1">
              <button onClick={handleCopy} className="text-neutral-600 hover:text-neutral-400 transition-colors p-1" title="Copy">
                {copied ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
              </button>
              <button onClick={() => setShowRaw(!showRaw)} className="text-neutral-600 hover:text-neutral-400 transition-colors p-1" title={showRaw ? 'Formatted' : 'Raw'}>
                {showRaw ? <Eye className="w-3 h-3" /> : <EyeOff className="w-3 h-3" />}
              </button>
              {files.length > 0 && (
                <button onClick={() => downloadFilesAsZip(files)} className="text-neutral-600 hover:text-neutral-400 transition-colors p-1 flex items-center gap-1" title="Download all files">
                  <Download className="w-3 h-3" />
                  <span className="text-[10px]">{files.length} file{files.length > 1 ? 's' : ''}</span>
                </button>
              )}
              {hasOnlyNonWebFiles && onFollowUp && (
                <button
                  onClick={handleWebPreview}
                  className="ml-1 flex items-center gap-1 px-2 py-1 rounded-md bg-blue-500/10 border border-blue-500/30 text-blue-300 hover:bg-blue-500/20 hover:border-blue-500/50 transition-colors"
                  title="Ask the AI to also produce a browser-viewable HTML version"
                >
                  <Play className="w-3 h-3" />
                  <span className="text-[10px] font-medium">Generate Web Preview</span>
                </button>
              )}
            </div>
            <FilePreviewDialog file={previewFile} open={previewOpen} onOpenChange={setPreviewOpen} />
          </div>
        )}
      </div>
    </motion.div>
  )
}

// ─── Connection settings panel ───────────────────────────────────────────────

function ConnectionSettings() {
  const [open, setOpen] = useState(false)
  const [tab, setTab] = useState<'servers' | 'key' | 'ollama'>('servers')
  const [customKey, setCustomKey] = useState('')
  const [ollamaUrl, setOllamaUrlState] = useState('')
  const [showKey, setShowKey] = useState(false)

  useEffect(() => {
    if (open) {
      setCustomKey(getGroqKey() || '')
      setOllamaUrlState(getOllamaUrl())
    }
  }, [open])

  const activeServer = getActiveServer()

  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger asChild>
        <Button variant="ghost" size="icon" className="text-neutral-400 hover:text-white">
          <Settings className="w-4 h-4" />
        </Button>
      </SheetTrigger>
      <SheetContent side="right" className="w-80 p-0 bg-[#0a0a0a] border-white/[0.06]">
        <SheetHeader className="p-4 pb-0">
          <SheetTitle className="text-sm">Connection Settings</SheetTitle>
        </SheetHeader>
        <div className="p-4 space-y-4">
          <div className="flex gap-1 bg-white/[0.03] rounded-lg p-1">
            {(['servers', 'key', 'ollama'] as const).map((t) => (
              <button
                key={t}
                onClick={() => setTab(t)}
                className={`flex-1 text-xs py-1.5 rounded-md transition-colors ${
                  tab === t ? 'bg-white/[0.06] text-white' : 'text-neutral-500 hover:text-neutral-300'
                }`}
              >
                {t === 'servers' ? 'Servers' : t === 'key' ? 'Custom Key' : 'Ollama'}
              </button>
            ))}
          </div>

          {tab === 'servers' && (
            <div className="space-y-2">
              <button
                onClick={() => { setActiveServer('auto') }}
                className={`w-full text-left px-3 py-2.5 rounded-lg border transition-colors ${
                  !localStorage.getItem('trident_server_id')
                    ? 'border-white/10 bg-white/[0.04]'
                    : 'border-white/[0.06] hover:border-white/10'
                }`}
              >
                <div className="text-xs font-medium text-neutral-200">Auto (Recommended)</div>
                <div className="text-[10px] text-neutral-500 mt-0.5">Round-robin across all servers</div>
              </button>
              {GROQ_SERVERS.map((s: GroqServer) => (
                <button
                  key={s.id}
                  onClick={() => setActiveServer(s.id)}
                  className={`w-full text-left px-3 py-2.5 rounded-lg border transition-colors ${
                    activeServer.id === s.id
                      ? 'border-white/10 bg-white/[0.04]'
                      : 'border-white/[0.06] hover:border-white/10'
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium text-neutral-200">{s.name}</span>
                    {activeServer.id === s.id && (
                      <span className="text-[9px] text-green-500">Active</span>
                    )}
                  </div>
                  <div className="text-[10px] text-neutral-600 mt-0.5">~{s.maxUsers} users capacity</div>
                </button>
              ))}
            </div>
          )}

          {tab === 'key' && (
            <div className="space-y-3">
              <p className="text-[11px] text-neutral-500">
                Override with your own Groq API key. Leaves server keys untouched.
              </p>
              <div className="relative">
                <input
                  type={showKey ? 'text' : 'password'}
                  value={customKey}
                  onChange={(e) => { setCustomKey(e.target.value); setGroqKey(e.target.value) }}
                  placeholder="gsk_..."
                  className="w-full bg-white/[0.03] border border-white/[0.06] rounded-lg px-3 py-2 text-xs text-neutral-200 placeholder:text-neutral-600 focus:outline-none focus:border-white/10"
                />
                <button onClick={() => setShowKey(!showKey)} className="absolute right-2 top-1/2 -translate-y-1/2 text-neutral-600 hover:text-neutral-400">
                  {showKey ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                </button>
              </div>
            </div>
          )}

          {tab === 'ollama' && (
            <div className="space-y-3">
              <p className="text-[11px] text-neutral-500">
                Connect to a local Ollama instance. Requires Ollama running on your machine.
              </p>
              <input
                value={ollamaUrl}
                onChange={(e) => { setOllamaUrlState(e.target.value); setOllamaUrl(e.target.value) }}
                placeholder="http://localhost:11434"
                className="w-full bg-white/[0.03] border border-white/[0.06] rounded-lg px-3 py-2 text-xs text-neutral-200 placeholder:text-neutral-600 focus:outline-none focus:border-white/10"
              />
            </div>
          )}
        </div>
      </SheetContent>
    </Sheet>
  )
}

// ─── Sidebar content ─────────────────────────────────────────────────────────

function SidebarContent({ onClose }: { onClose?: () => void }) {
  const {
    conversations,
    activeConversationId,
    setActiveConversation,
    createConversation,
    setView,
    tokensUsed,
    tokenLimit,
  } = useAppStore()

  const pct = tokenLimit > 0 ? Math.min((tokensUsed / tokenLimit) * 100, 100) : 0

  return (
    <div className="flex flex-col h-full">
      <div className="p-4">
        <Button
          variant="outline"
          className="w-full justify-start gap-2 border-white/[0.06] text-xs hover:bg-white/[0.04] hover:text-white"
          onClick={() => { createConversation(); onClose?.() }}
        >
          <Plus className="w-3.5 h-3.5" /> New Chat
        </Button>
      </div>

      <ScrollArea className="flex-1 px-2">
        <div className="space-y-0.5">
          {conversations.map((c) => (
            <button
              key={c.id}
              onClick={() => { setActiveConversation(c.id); onClose?.() }}
              className={`w-full text-left px-3 py-2 rounded-md text-xs flex items-center gap-2 transition-colors ${
                c.id === activeConversationId
                  ? 'bg-white/[0.06] text-white'
                  : 'text-neutral-500 hover:bg-white/[0.03] hover:text-neutral-300'
              }`}
            >
              <MessageSquare className="w-3 h-3 shrink-0" />
              <span className="truncate">{c.title}</span>
            </button>
          ))}
        </div>
      </ScrollArea>

      <div className="p-4 border-t border-white/[0.06] space-y-3">
        <div>
          <div className="flex justify-between text-[11px] mb-1.5">
            <span className="text-neutral-600">Tokens</span>
            <span className="text-neutral-500 font-mono">
              {formatTokens(tokensUsed)} / {formatTokens(tokenLimit)}
            </span>
          </div>
          <div className="h-1 bg-white/[0.04] rounded-full overflow-hidden">
            <div
              className={`h-full rounded-full transition-all ${pct > 80 ? 'bg-red-500/60' : 'bg-white/20'}`}
              style={{ width: `${pct}%` }}
            />
          </div>
        </div>

        <Separator className="bg-white/[0.06]" />

        <Button
          variant="ghost"
          size="sm"
          className="w-full justify-start gap-2 text-neutral-500 hover:text-white text-xs"
          onClick={() => setView('landing')}
        >
          <ChevronLeft className="w-3.5 h-3.5" /> Back to Home
        </Button>
      </div>
    </div>
  )
}

// ─── Model + Scale picker (Normal vs Tritos, each independently scalable) ───

const NORMAL_SCALES: NormalScale[] = ['draft', 'standard', 'extended', 'ultra']
const TRITOS_SCALES: TritosScale[] = ['standard', 'extended', 'ultra']

function ModelScalePicker() {
  const { modelChoice, setModelChoice, normalScale, setNormalScale, tritosScale, setTritosScale } = useAppStore()
  const isTritos = modelChoice === 'tritos'
  const activeScale = isTritos ? tritosScale : normalScale

  return (
    <div className="max-w-3xl mx-auto w-full flex flex-col gap-2">
      {/* Model toggle */}
      <div className="flex items-center gap-1.5 p-0.5 rounded-lg bg-white/[0.03] border border-white/[0.06] w-fit">
        <button
          onClick={() => setModelChoice('normal')}
          className={`flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[11px] font-semibold transition-colors ${!isTritos ? 'bg-blue-500/20 text-blue-300' : 'text-neutral-500 hover:text-neutral-300'}`}
        >
          <Sparkles className="w-3 h-3" />
          Normal
        </button>
        <button
          onClick={() => setModelChoice('tritos')}
          className={`flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[11px] font-semibold transition-colors ${isTritos ? 'bg-amber-500/20 text-amber-300' : 'text-neutral-500 hover:text-neutral-300'}`}
        >
          <Image src="/tritos-icon.png" alt="" width={14} height={14} quality={100} className="w-3.5 h-3.5 rounded-sm" />
          Tritos
        </button>
      </div>

      {/* Scale selector — options differ per model (Normal has Draft, Tritos doesn't) */}
      <div className="flex items-center gap-1.5">
        {(isTritos ? TRITOS_SCALES : NORMAL_SCALES).map((s) => {
          const active = s === activeScale
          const label = isTritos ? getTritosScaleLabel(s as TritosScale) : getNormalScaleLabel(s as NormalScale)
          return (
            <button
              key={s}
              onClick={() => isTritos ? setTritosScale(s as TritosScale) : setNormalScale(s as NormalScale)}
              className={`px-2.5 py-1 rounded-md text-[10px] font-medium transition-colors border ${
                active
                  ? isTritos ? 'bg-amber-500/15 border-amber-500/40 text-amber-300' : 'bg-blue-500/15 border-blue-500/40 text-blue-300'
                  : 'border-white/[0.06] text-neutral-500 hover:text-neutral-300'
              }`}
            >
              {label}
            </button>
          )
        })}
      </div>

      {isTritos && (
        <div className="px-2.5 py-2 rounded-lg bg-amber-500/10 border border-amber-500/30 flex items-center gap-2">
          <Image
            src="/tritos-icon.png"
            alt="Tritos"
            width={28}
            height={28}
            quality={100}
            className="w-7 h-7 shrink-0 rounded-md ring-1 ring-amber-400/30"
          />
          <div className="flex flex-col gap-0.5 min-w-0">
            <span className="text-[10px] font-semibold text-amber-300 leading-tight">
              Tritos Mode Active — {getTritosScaleLabel(tritosScale)}
            </span>
            <span className="text-[9px] text-amber-300/70 leading-tight">
              Playtests every output · Upgrades prompts · Questions its own assumptions
              {tritosScale === 'ultra' && ' · Runs an adversarial edge-case pass too'}
            </span>
          </div>
        </div>
      )}
    </div>
  )
}

// ─── Main chat view ──────────────────────────────────────────────────────────

export function ChatView() {
  const [input, setInput] = useState('')
  const messagesEndRef = useRef<HTMLDivElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)

  const {
    conversations,
    activeConversationId,
    addMessage,
    createConversation,
    isGenerating,
    setIsGenerating,
    activeAgent,
    setActiveAgent,
    addTokens,
    sidebarOpen,
    setSidebarOpen,
    modelChoice,
    normalScale,
    tritosScale,
  } = useAppStore()

  const [previewAllOpen, setPreviewAllOpen] = useState(false)

  const activeConversation = conversations.find((c) => c.id === activeConversationId)
  const messages = activeConversation?.messages || []

  // Collect ALL files from ALL assistant messages in this conversation
  const allConversationFiles = useMemo(() => {
    const allFiles: ExtractedFile[] = []
    for (const msg of messages) {
      if (msg.role === 'assistant' && !msg.content.startsWith('⚠️')) {
        allFiles.push(...extractFiles(msg.content))
      }
    }
    // Deduplicate by filename (keep latest version)
    const seen = new Map<string, ExtractedFile>()
    for (const f of allFiles) {
      seen.set(f.name.toLowerCase(), f)
    }
    return Array.from(seen.values())
  }, [messages])

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages.length, isGenerating])

  const handleSubmit = async (eOrText?: FormEvent | string, retryOpts?: { forceOpenRouterSpecialist?: boolean }) => {
    // This handler accepts either a FormEvent (from the form's onSubmit) or
    // a plain string (from a follow-up button like "Generate Web Preview").
    // That way ChatMessage children can trigger a new turn with a specific
    // prompt without needing their own input state.
    if (eOrText && typeof eOrText === 'object') {
      eOrText.preventDefault()
    }
    const text = (typeof eOrText === 'string' ? eOrText : input).trim()
    if (!text || isGenerating) return

    let convId = activeConversationId
    if (!convId) convId = createConversation()

    // Retries (after a "switch backend?" prompt) resend the same user turn —
    // don't add a duplicate user message bubble for those.
    if (!retryOpts?.forceOpenRouterSpecialist) {
      const userMsg: Message = {
        id: `msg-${Date.now()}`,
        role: 'user',
        content: text,
        timestamp: Date.now(),
      }
      addMessage(convId, userMsg)
    }
    // Only clear the visible input box if the user submitted from it.
    if (typeof eOrText !== 'string') {
      setInput('')
      if (textareaRef.current) textareaRef.current.style.height = 'auto'
    }

    setIsGenerating(true)

    try {
      // Send at most the last 4 messages, and truncate each one to keep the
      // total payload small. The server also enforces a hard context budget,
      // but truncating here first means less data over the wire and avoids
      // hitting Vercel's 4.5MB serverless request body limit on long chats.
      const MAX_MSG_CHARS = 6000
      const history = messages.slice(-4).map((m) => {
        const c = m.content
        if (c.length <= MAX_MSG_CHARS) return { role: m.role, content: c }
        // Keep head + tail so context and final code are both preserved.
        const head = c.slice(0, Math.floor(MAX_MSG_CHARS * 0.55))
        const tail = c.slice(c.length - Math.floor(MAX_MSG_CHARS * 0.45))
        return {
          role: m.role,
          content: `${head}\n\n…[truncated ${c.length - MAX_MSG_CHARS} chars]…\n\n${tail}`,
        }
      })
      const result = await sendChatGroq(text, activeAgent, history, {
        model: modelChoice,
        normalScale,
        tritosScale,
        forceOpenRouterSpecialist: retryOpts?.forceOpenRouterSpecialist,
      })

      if (result.needsModelSwitch) {
        addMessage(convId!, {
          id: `msg-${Date.now()}`,
          role: 'assistant',
          content: result.message || `${result.modelTrack === 'tritos' ? 'Tritos' : 'Normal'} is currently rate-limited.`,
          agent: activeAgent || 'game_coder',
          timestamp: Date.now(),
          needsModelSwitch: true,
          modelTrack: result.modelTrack,
          canSwitchToOpenRouter: result.canSwitchToOpenRouter,
          originalUserText: text,
        })
        return
      }

      addMessage(convId!, {
        id: `msg-${Date.now()}`,
        role: 'assistant',
        content: result.content,
        agent: result.agent,
        timestamp: Date.now(),
        tritosMode: !!result.tritosMode,
      })
      addTokens(result.tokensUsed || 0)
    } catch (err) {
      let errMsg = err instanceof Error ? err.message : 'Unknown error'
      // Log the real error so it's visible in the browser console / Vercel logs.
      console.error('[TridentAI] Chat request failed:', err)
      // Sanitize: only hide messages that could leak raw request/response
      // internals (a literal API key, or a raw JSON error blob). Everything
      // else — including our own deliberately user-facing messages — passes
      // through untouched.
      if (errMsg.includes('gsk_') || /^\s*\{/.test(errMsg) || errMsg.includes('"error"')) {
        errMsg = 'Something went wrong talking to the AI provider. Please try again in a moment.'
      }
      addMessage(convId!, {
        id: `msg-${Date.now()}`,
        role: 'assistant',
        content: `⚠️ ${errMsg}`,
        agent: activeAgent || 'game_coder',
        timestamp: Date.now(),
      })
    } finally {
      setIsGenerating(false)
    }
  }

  // Resend the original user turn, forcing the OpenRouter backup model
  // instead of Groq — triggered by the "Switch backend?" button.
  const handleSwitchModel = (originalText: string) => {
    handleSubmit(originalText, { forceOpenRouterSpecialist: true })
  }

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); handleSubmit() }
  }

  const handleTextareaInput = () => {
    const ta = textareaRef.current
    if (ta) { ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight, 200) + 'px' }
  }

  return (
    <div className="h-screen flex flex-col bg-background">
      {/* Header */}
      <header className="h-13 border-b border-white/[0.06] flex items-center justify-between px-4 shrink-0 bg-[#050505]/95 backdrop-blur-md">
        <div className="flex items-center gap-3">
          <Sheet open={sidebarOpen} onOpenChange={setSidebarOpen}>
            <SheetTrigger asChild>
              <Button variant="ghost" size="icon" className="md:hidden text-neutral-400 hover:text-white">
                <Menu className="w-4 h-4" />
              </Button>
            </SheetTrigger>
            <SheetContent side="left" className="w-72 p-0 bg-[#0a0a0a] border-white/[0.06]">
              <SheetHeader className="p-4 pb-0">
                <SheetTitle className="flex items-center gap-2 text-sm">
                  <Image src="/logo.png" alt="Trident AI" width={600} height={540} quality={100} className="opacity-90 h-9 w-auto" />
                </SheetTitle>
              </SheetHeader>
              <SidebarContent onClose={() => setSidebarOpen(false)} />
            </SheetContent>
          </Sheet>

          <div className="flex items-center gap-2.5">
            <Image src="/logo.png" alt="Trident AI" width={600} height={540} quality={100} className="opacity-90 h-10 w-auto" />
            {isGenerating && (
              <Badge variant="outline" className="text-[10px] border-white/[0.06] text-neutral-500">
                Generating...
              </Badge>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2">
          {/* Preview All button */}
          {allConversationFiles.length > 0 && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setPreviewAllOpen(true)}
              className="h-8 px-3 gap-1.5 text-xs text-blue-400 hover:text-blue-300 hover:bg-blue-500/10 border border-blue-500/20 hover:border-blue-500/30 transition-all"
            >
              <Play className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Preview All</span>
              <span className="text-[10px] text-blue-500/70 tabular-nums">({allConversationFiles.length})</span>
            </Button>
          )}
          <Select value={activeAgent || 'auto'} onValueChange={(v) => setActiveAgent(v === 'auto' ? null : v)}>
            <SelectTrigger className="w-[140px] h-8 text-xs border-white/[0.06] bg-white/[0.02]">
              <SelectValue placeholder="Team-Work" />
            </SelectTrigger>
            <SelectContent className="bg-[#111] border-white/[0.06]">
              <SelectItem value="auto">Team-Work</SelectItem>
              {GROQ_AGENTS.map((a) => (
                <SelectItem key={a.key} value={a.key}>
                  <span className="flex items-center gap-2">
                    <span className="text-neutral-500">{a.name}</span>
                  </span>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <ConnectionSettings />
          <PreviewAllDialog files={allConversationFiles} open={previewAllOpen} onOpenChange={setPreviewAllOpen} />
        </div>
      </header>

      <div className="flex-1 flex overflow-hidden">
        {/* Desktop sidebar */}
        <aside className="hidden md:flex w-60 flex-col border-r border-white/[0.06] bg-[#0a0a0a] shrink-0">
          <SidebarContent />
        </aside>

        {/* Chat area */}
        <div className="flex-1 flex flex-col min-w-0">
          {messages.length === 0 ? (
            <div className="flex-1 flex items-center justify-center p-8 overflow-y-auto custom-scrollbar">
              <div className="text-center max-w-lg">
                <motion.div
                  initial={{ opacity: 0, scale: 0.95 }}
                  animate={{ opacity: 1, scale: 1 }}
                  transition={{ duration: 0.4 }}
                >
                  <h2 className="text-xl font-semibold mb-2">What are you building?</h2>
                  <p className="text-neutral-500 text-sm mb-8">
                    Describe your game dev task. The conductor picks the right specialist.
                  </p>
                </motion.div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-left">
                  {[
                    { text: 'Write a player controller in Unity C#', agent: 'game_coder' },
                    { text: 'Create a health bar HUD with Tailwind', agent: 'ui_2d' },
                    { text: 'Write a GLSL water shader', agent: '3d_graphics' },
                    { text: 'Build an enemy AI state machine', agent: 'game_coder' },
                  ].map((suggestion, i) => (
                    <motion.button
                      key={i}
                      initial={{ opacity: 0, y: 8 }}
                      animate={{ opacity: 1, y: 0 }}
                      transition={{ delay: 0.2 + i * 0.08 }}
                      onClick={() => setInput(suggestion.text)}
                      className="p-3 rounded-lg border border-white/[0.06] hover:border-white/10 bg-white/[0.02] hover:bg-white/[0.04] transition-colors text-left group"
                    >
                      <p className="text-xs text-neutral-400 group-hover:text-neutral-300">{suggestion.text}</p>
                      <p className="text-[11px] text-neutral-600 mt-1.5">
                        {GROQ_AGENTS.find((a) => a.key === suggestion.agent)?.name}
                      </p>
                    </motion.button>
                  ))}
                </div>
              </div>
            </div>
          ) : (
            <div className="flex-1 overflow-y-auto custom-scrollbar">
              <div className="max-w-3xl mx-auto py-4 space-y-0.5 min-h-full flex flex-col justify-end">
                <AnimatePresence mode="popLayout">
                  {messages.map((msg) => (
                    <ChatMessage key={msg.id} message={msg} onFollowUp={(p) => handleSubmit(p)} onSwitchModel={handleSwitchModel} />
                  ))}
                </AnimatePresence>
                {isGenerating && <TypingIndicator agent={activeAgent || 'game_coder'} useTritos={modelChoice === 'tritos'} />}
                <div ref={messagesEndRef} />
              </div>
            </div>
          )}

          {/* Input area */}
          <div className="border-t border-white/[0.06] p-4 pb-3 bg-[#050505]">
            <div className="max-w-3xl mx-auto flex justify-end mb-1.5">
              <Image
                src="/mascot.png"
                alt=""
                width={44}
                height={44}
                quality={100}
                className="opacity-60 rounded-xl"
              />
            </div>
            <form onSubmit={handleSubmit} className="max-w-3xl mx-auto flex items-end gap-2">
              <div className="relative flex-1">
                <Textarea
                  ref={textareaRef}
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  onKeyDown={handleKeyDown}
                  onInput={handleTextareaInput}
                  placeholder="Ask about game dev... (Shift+Enter for new line)"
                  className="min-h-[42px] max-h-[200px] resize-none bg-white/[0.03] border-white/[0.06] text-sm placeholder:text-neutral-600 focus-visible:ring-white/10"
                  rows={1}
                  disabled={isGenerating}
                />
              </div>
              <Button
                type="submit"
                size="icon"
                disabled={!input.trim() || isGenerating}
                className="h-[42px] w-[42px] shrink-0 bg-white text-black hover:bg-neutral-200"
              >
                <Send className="w-3.5 h-3.5" />
              </Button>
            </form>
            <div className="max-w-3xl mx-auto mt-2.5">
              <ModelScalePicker />
            </div>
            <p className="text-[10px] text-neutral-700 text-center mt-2">
              Multi-agent AI — auto-failover across servers.
            </p>
          </div>
        </div>
      </div>
    </div>
  )
}