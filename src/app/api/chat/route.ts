import { NextRequest, NextResponse } from 'next/server'
import { upgradePrompt } from '@/lib/prompt-upgrade'

const GROQ_API_KEY = process.env.GROQ_API_KEY || ''
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY || ''

const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions'
const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions'

const CONDUCTOR_MODEL = 'qwen/qwen3-32b'

const AGENT_CONFIG: Record<string, { model: string; provider: 'groq' | 'openrouter'; system: string }> = {
  core_coder: {
    model: 'qwen/qwen3-32b',
    provider: 'groq',
    system: 'You are an expert programmer specializing in game development. Write clean, well-commented, production-quality code. Use C# for Unity or C++ for Unreal unless specified otherwise. Always explain your approach briefly.',
  },
  ui_designer: {
    model: 'mistralai/mistral-nemo-instruct-2407',
    provider: 'openrouter',
    system: 'You are a senior UI/UX developer. Create beautiful, responsive interfaces using HTML, CSS, React, Tailwind CSS. For game UIs, focus on clean HUD design, intuitive menus, and smooth animations. Always provide complete, runnable code with explanations.',
  },
  game_logic: {
    model: 'meta-llama/llama-3.1-8b-instruct',
    provider: 'groq',
    system: 'You are a gameplay programmer with deep expertise in game mechanics. Design physics systems, collision detection, AI behavior, inventory, save/load, state machines, game loops, and pathfinding. Write C# for Unity or C++ for Unreal. Explain design decisions.',
  },
  shader_3d: {
    model: 'qwen/qwen3-32b',
    provider: 'groq',
    system: 'You are a technical artist specializing in 3D graphics and shaders. Write GLSL and HLSL shaders, procedural mesh generation, terrain generators, particle systems, and Blender Python scripts. Comment shader code thoroughly.',
  },
  code_reviewer: {
    model: 'deepseek/deepseek-coder-v2-lite-instruct',
    provider: 'openrouter',
    system: 'You are a senior code reviewer. When given code: 1) Identify bugs and logic errors, 2) Suggest performance optimizations, 3) Check for security vulnerabilities, 4) Recommend best practices, 5) Rate code quality out of 10. Be specific with line references.',
  },
}

const ROUTING_SYSTEM = `You are a task router for a game development AI team. Given the user message, respond with ONLY one of these exact keys:
- core_coder: General programming, algorithms, APIs, data structures
- ui_designer: UI, frontend, HUD, menus, layouts, animations
- game_logic: Physics, collision, enemy AI, inventory, state machines, game loops
- shader_3d: Shaders, 3D graphics, procedural generation, visual effects
- code_reviewer: Reviewing, debugging, fixing, or improving existing code

Respond with ONLY the key, nothing else.`

async function callGroq(messages: { role: string; content: string }[], model: string): Promise<{ content: string; tokens: number }> {
  const res = await fetch(GROQ_URL, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${GROQ_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ model, messages, temperature: 0.7, max_tokens: 4096 }),
  })
  if (!res.ok) {
    const err = await res.text()
    throw new Error(`Groq API error: ${res.status} ${err}`)
  }
  const data = await res.json()
  return {
    content: data.choices[0]?.message?.content || '',
    tokens: (data.usage?.prompt_tokens || 0) + (data.usage?.completion_tokens || 0),
  }
}

async function callOpenRouter(messages: { role: string; content: string }[], model: string): Promise<{ content: string; tokens: number }> {
  const res = await fetch(OPENROUTER_URL, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${OPENROUTER_API_KEY}`,
      'Content-Type': 'application/json',
      'HTTP-Referer': 'https://trident-ai.dev',
    },
    body: JSON.stringify({ model, messages, temperature: 0.7, max_tokens: 4096 }),
  })
  if (!res.ok) {
    const err = await res.text()
    throw new Error(`OpenRouter API error: ${res.status} ${err}`)
  }
  const data = await res.json()
  return {
    content: data.choices[0]?.message?.content || '',
    tokens: (data.usage?.prompt_tokens || 0) + (data.usage?.completion_tokens || 0),
  }
}

export async function POST(request: NextRequest) {
  let message = ''
  let forcedAgent: string | undefined
  let history: { role: string; content: string }[] | undefined

  try {
    const body = await request.json()
    message = body.message
    forcedAgent = body.agent
    history = body.history

    if (!message?.trim()) {
      return NextResponse.json({ error: 'Message is required' }, { status: 400 })
    }

    // ─── PromptForge: silent prompt upgrade ────────────────────────────────
    // Same logic as /api/trident-chat: rewrite the user's raw message into a
    // clearer, more actionable prompt before routing / calling the model.
    // Failures are non-fatal — we fall back to the original message.
    // Disable via TRIDENT_PROMPT_UPGRADE_DISABLED=1, bypass per-message with `//raw`.
    const groqServerKey = process.env.GROQ_API_KEY || process.env.GROQ_KEY || ''
    const upgradeServers = groqServerKey
      ? [{ id: 'groq', name: 'Groq default', key: groqServerKey.trim() }]
      : []
    const upgrade = await upgradePrompt(message, upgradeServers)
    const effectiveMessage = upgrade.message

    let agentKey = forcedAgent || null

    // Route via conductor if no agent forced
    if (!agentKey) {
      try {
        const routeResult = await callGroq(
          [
            { role: 'system', content: ROUTING_SYSTEM },
            { role: 'user', content: effectiveMessage },
          ],
          CONDUCTOR_MODEL
        )
        const routeText = routeResult.content.trim().toLowerCase()
        const validKeys = Object.keys(AGENT_CONFIG)
        agentKey = validKeys.find((k) => routeText.includes(k)) || 'core_coder'
      } catch {
        agentKey = 'core_coder'
      }
    }

    const agent = AGENT_CONFIG[agentKey]
    if (!agent) {
      return NextResponse.json({ error: `Unknown agent: ${agentKey}` }, { status: 400 })
    }

    const messages: { role: string; content: string }[] = [
      { role: 'system', content: agent.system },
    ]

    if (history && history.length > 0) {
      const recentHistory = history.slice(-6)
      messages.push(...recentHistory)
    }

    messages.push({ role: 'user', content: effectiveMessage })

    let result: { content: string; tokens: number }
    if (agent.provider === 'groq') {
      result = await callGroq(messages, agent.model)
    } else {
      result = await callOpenRouter(messages, agent.model)
    }

    return NextResponse.json({
      content: result.content,
      agent: agentKey,
      tokensUsed: result.tokens,
      promptUpgraded: upgrade.upgraded,
      promptUpgradeReason: upgrade.reason,
    })
  } catch (error) {
    const msg = error instanceof Error ? error.message : 'Unknown error'
    // Return demo response if no API keys configured
    if (msg.includes('API error') || msg.includes('fetch failed')) {
      return NextResponse.json({
        content: getDemoResponse(message, forcedAgent),
        agent: forcedAgent || 'core_coder',
        tokensUsed: 150,
        demo: true,
      })
    }
    return NextResponse.json({ error: msg }, { status: 500 })
  }
}

function getDemoResponse(message: string, agent?: string): string {
  const lower = message.toLowerCase()

  if (lower.includes('shader') || lower.includes('glsl') || lower.includes('hlsl') || agent === 'shader_3d') {
    return `## 3D & Shader Artist Response

Here's a holographic shader effect:

\`\`\`glsl
// Holographic Fragment Shader
uniform float uTime;
uniform vec3 uColor;
varying vec2 vUv;
varying vec3 vNormal;

void main() {
    float scanLine = sin(vUv.y * 200.0 + uTime * 2.0) * 0.5 + 0.5;
    scanLine = smoothstep(0.3, 0.7, scanLine);
    float fresnel = pow(1.0 - dot(vNormal, vec3(0.0, 0.0, 1.0)), 3.0);
    vec3 color = uColor + vec3(sin(uTime), sin(uTime + 2.094), sin(uTime + 4.189)) * 0.1;
    float alpha = fresnel * 0.6 + scanLine * 0.3 + 0.1;
    gl_FragColor = vec4(color, alpha);
}
\`\`\`

This shader creates a holographic effect with animated scan lines, fresnel rim lighting, and subtle color shifting.`
  }

  if (lower.includes('ui') || lower.includes('hud') || lower.includes('menu') || lower.includes('layout') || agent === 'ui_designer') {
    return `## UI Designer Response

Here's a responsive game HUD layout using React + Tailwind:

\`\`\`tsx
import { useState } from 'react'

export function GameHUD() {
  const [health, setHealth] = useState(100)
  const [showMenu, setShowMenu] = useState(false)

  return (
    <div className="fixed inset-0 pointer-events-none">
      <div className="absolute top-4 left-4 pointer-events-auto">
        <div className="w-48 h-3 bg-black/50 rounded-full overflow-hidden backdrop-blur">
          <div
            className="h-full bg-gradient-to-r from-red-600 to-green-500 transition-all"
            style={{ width: health + '%' }}
          />
        </div>
        <span className="text-white text-xs mt-1 block">HP: {health}/100</span>
      </div>
      <div className="absolute top-4 right-4">
        <span className="text-white text-2xl font-bold drop-shadow-lg">12,450</span>
      </div>
    </div>
  )
}
\`\`\`

This HUD includes a gradient health bar and score display with backdrop blur.`
  }

  if (lower.includes('physics') || lower.includes('collision') || lower.includes('enemy') || lower.includes('ai') || lower.includes('state machine') || agent === 'game_logic') {
    return `## Game Logic Response

Here's an enemy AI state machine in Unity C#:

\`\`\`csharp
using UnityEngine;

public enum EnemyState { Idle, Patrol, Chase, Attack, Death }

public class EnemyAI : MonoBehaviour
{
    public float moveSpeed = 3f;
    public float chaseRange = 8f;
    public float attackRange = 1.5f;
    public Transform[] patrolPoints;
    public Transform player;

    private EnemyState currentState = EnemyState.Idle;
    private int currentPatrolIndex = 0;
    private float stateTimer = 0f;

    void Update()
    {
        stateTimer += Time.deltaTime;
        float dist = Vector3.Distance(transform.position, player.position);

        switch (currentState)
        {
            case EnemyState.Idle:
                if (dist < chaseRange) TransitionTo(EnemyState.Chase);
                else if (stateTimer > 2f) TransitionTo(EnemyState.Patrol);
                break;
            case EnemyState.Patrol:
                if (dist < chaseRange) TransitionTo(EnemyState.Chase);
                else MoveTowards(patrolPoints[currentPatrolIndex].position);
                break;
            case EnemyState.Chase:
                if (dist < attackRange) TransitionTo(EnemyState.Attack);
                else if (dist > chaseRange * 1.5f) TransitionTo(EnemyState.Patrol);
                else MoveTowards(player.position);
                break;
            case EnemyState.Attack:
                transform.LookAt(player);
                if (dist > attackRange * 1.2f) TransitionTo(EnemyState.Chase);
                break;
        }
    }

    void TransitionTo(EnemyState newState)
    {
        currentState = newState;
        stateTimer = 0f;
    }

    void MoveTowards(Vector3 target)
    {
        Vector3 dir = (target - transform.position).normalized;
        transform.position += dir * moveSpeed * Time.deltaTime;
        transform.LookAt(target);
    }
}
\`\`\`

This implements a complete enemy AI with 5 states: Idle, Patrol, Chase, Attack, Death. The enemy uses distance-based transitions and smoothly moves between waypoints.`
  }

  if (lower.includes('review') || lower.includes('bug') || lower.includes('fix') || lower.includes('debug') || agent === 'code_reviewer') {
    return `## Code Reviewer Response

I'd be happy to review your code. Please paste the code you'd like me to analyze, and I'll check for:

1. **Bugs and Logic Errors** - Incorrect conditions, off-by-one errors, null references
2. **Performance Issues** - Unnecessary allocations, inefficient loops, GC pressure
3. **Security Vulnerabilities** - Injection risks, exposed sensitive data
4. **Best Practices** - Naming conventions, code organization, SOLID principles
5. **Quality Rating** - Score out of 10 with specific improvement suggestions

Paste your code and I'll get started!`
  }

  return `## Core Coder Response

I can help you with that! Here's a solid foundation:

\`\`\`csharp
using UnityEngine;
using System.Collections.Generic;

public class GameManager : MonoBehaviour
{
    public static GameManager Instance { get; private set; }
    public int Score { get; private set; }
    public bool IsPaused { get; private set; }
    private List<IGameSystem> systems = new List<IGameSystem>();

    void Awake()
    {
        if (Instance != null && Instance != this) { Destroy(gameObject); return; }
        Instance = this;
        DontDestroyOnLoad(gameObject);
    }

    void Update()
    {
        if (!IsPaused)
        {
            float dt = Time.deltaTime;
            foreach (var system in systems) system.OnUpdate(dt);
        }
    }

    public void RegisterSystem(IGameSystem system) => systems.Add(system);
    public void AddScore(int amount) => Score += amount;
    public void TogglePause() => IsPaused = !IsPaused;
}

public interface IGameSystem { void OnUpdate(float deltaTime); }
\`\`\`

This is a clean GameManager singleton with a system-based architecture. Register different game systems (input, audio, physics) and they all update through a single loop.`
}
