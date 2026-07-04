'use client'

import Image from 'next/image'
import { motion } from 'framer-motion'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from '@/components/ui/card'
import { useAppStore, AGENTS, TIERS, formatTokens } from '@/lib/store'
import { ArrowRight, Check, Code, Layers, Cpu, Shield } from 'lucide-react'

const fadeUp = {
  hidden: { opacity: 0, y: 16 },
  visible: (i: number) => ({
    opacity: 1,
    y: 0,
    transition: { delay: i * 0.08, duration: 0.5, ease: [0.25, 0.4, 0.25, 1] },
  }),
}

const agentIcons: Record<string, React.ReactNode> = {
  core_coder: <Code className="w-5 h-5" />,
  ui_designer: <Layers className="w-5 h-5" />,
  game_logic: <Cpu className="w-5 h-5" />,
  shader_3d: <Shield className="w-5 h-5" />,
  code_reviewer: <Shield className="w-5 h-5" />,
}

export function LandingPage() {
  const { setView, createConversation } = useAppStore()

  const handleGetStarted = () => {
    createConversation()
  }

  return (
    <div className="min-h-screen flex flex-col">
      {/* Nav */}
      <nav className="fixed top-0 left-0 right-0 z-50 border-b border-white/[0.06] bg-[#050505]/80 backdrop-blur-md">
        <div className="max-w-6xl mx-auto px-6 h-14 flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <Image src="/logo.png" alt="Trident AI" width={600} height={540} quality={100} className="opacity-90 h-11 w-auto" />
            <span className="text-sm font-semibold tracking-wide uppercase">Trident AI</span>
          </div>
          <div className="flex items-center gap-2">
            <Button variant="ghost" size="sm" className="text-xs text-neutral-400 hover:text-white" onClick={handleGetStarted}>
              Open Chat
            </Button>
            <Button size="sm" className="bg-white text-black hover:bg-neutral-200 text-xs" onClick={handleGetStarted}>
              Get Started
            </Button>
          </div>
        </div>
      </nav>

      <main className="flex-1">
        {/* Hero — uses the banner image */}
        <section className="relative pt-14">
          <div className="relative w-full overflow-hidden">
            <Image
              src="/banner.png"
              alt="Trident AI"
              width={1440}
              height={500}
              className="w-full h-auto object-cover opacity-90"
              priority
            />
            <div className="absolute inset-0 bg-gradient-to-t from-[#050505] via-[#050505]/40 to-transparent" />
          </div>

          <div className="max-w-6xl mx-auto px-6 -mt-24 relative z-10 pb-24">
            <motion.div initial="hidden" animate="visible" className="max-w-xl">
              <motion.h1
                variants={fadeUp} custom={0}
                className="text-3xl sm:text-4xl lg:text-5xl font-bold tracking-tight leading-[1.1] mb-4"
              >
                Build games faster.
                <br />
                <span className="text-neutral-400">Ship smarter.</span>
              </motion.h1>
              <motion.p
                variants={fadeUp} custom={1}
                className="text-neutral-500 text-base sm:text-lg leading-relaxed mb-8 max-w-md"
              >
                A smart conductor routes your request to the right specialist.
                Five agents, one prompt, zero friction.
              </motion.p>
              <motion.div variants={fadeUp} custom={2} className="flex gap-3">
                <Button onClick={handleGetStarted} className="bg-white text-black hover:bg-neutral-200 text-sm">
                  Start Building <ArrowRight className="ml-1.5 w-3.5 h-3.5" />
                </Button>
                <Button
                  variant="outline"
                  className="border-white/10 text-neutral-300 hover:bg-white/5 hover:text-white text-sm"
                  onClick={() => document.getElementById('pricing')?.scrollIntoView({ behavior: 'smooth' })}
                >
                  View Pricing
                </Button>
              </motion.div>
            </motion.div>
          </div>
        </section>

        {/* Agents — minimal grid */}
        <section className="border-t border-white/[0.06]">
          <div className="max-w-6xl mx-auto px-6 py-20">
            <motion.div initial="hidden" whileInView="visible" viewport={{ once: true, margin: '-80px' }}>
              <motion.p variants={fadeUp} custom={0} className="text-xs font-medium uppercase tracking-widest text-neutral-500 mb-3">
                The Team
              </motion.p>
              <motion.h2 variants={fadeUp} custom={1} className="text-2xl sm:text-3xl font-bold mb-12">
                Five specialists. One conductor.
              </motion.h2>
            </motion.div>

            <motion.div
              initial="hidden" whileInView="visible" viewport={{ once: true, margin: '-40px' }}
              className="grid sm:grid-cols-2 lg:grid-cols-5 gap-3"
            >
              {AGENTS.map((agent, i) => (
                <motion.div key={agent.key} variants={fadeUp} custom={i}>
                  <Card className="bg-[#0a0a0a] border-white/[0.06] hover:border-white/10 transition-colors h-full">
                    <CardContent className="p-5">
                      <div className="w-9 h-9 rounded-lg bg-white/[0.04] border border-white/[0.06] flex items-center justify-center text-neutral-400 mb-4">
                        {agentIcons[agent.key] || <Code className="w-5 h-5" />}
                      </div>
                      <h3 className="text-sm font-semibold mb-1">{agent.name}</h3>
                      <p className="text-xs text-neutral-500 leading-relaxed">{agent.desc}</p>

                    </CardContent>
                  </Card>
                </motion.div>
              ))}
            </motion.div>
          </div>
        </section>

        {/* How it works — clean steps */}
        <section className="border-t border-white/[0.06] bg-[#0a0a0a]/50">
          <div className="max-w-6xl mx-auto px-6 py-20">
            <motion.div initial="hidden" whileInView="visible" viewport={{ once: true, margin: '-80px' }}>
              <motion.p variants={fadeUp} custom={0} className="text-xs font-medium uppercase tracking-widest text-neutral-500 mb-3">
                How It Works
              </motion.p>
              <motion.h2 variants={fadeUp} custom={1} className="text-2xl sm:text-3xl font-bold mb-12">
                Ask once. Get expert code.
              </motion.h2>
            </motion.div>

            <div className="grid md:grid-cols-3 gap-6">
              {[
                { num: '01', title: 'You Ask', desc: 'Describe what you need in plain English. A shader, a player controller, a HUD layout — anything game dev related.' },
                { num: '02', title: 'Conductor Routes', desc: 'A fast classifier analyzes your request and picks the best agent for the job. No manual selection needed.' },
                { num: '03', title: 'Specialist Delivers', desc: 'The selected agent writes production-quality code with clear explanations. Review it, iterate, ship it.' },
              ].map((step, i) => (
                <motion.div
                  key={i}
                  initial="hidden" whileInView="visible" viewport={{ once: true, margin: '-40px' }}
                  variants={fadeUp} custom={i}
                >
                  <div className="border-t border-white/[0.06] pt-6">
                    <span className="text-xs font-mono text-neutral-600 mb-3 block">{step.num}</span>
                    <h3 className="text-base font-semibold mb-2">{step.title}</h3>
                    <p className="text-sm text-neutral-500 leading-relaxed">{step.desc}</p>
                  </div>
                </motion.div>
              ))}
            </div>
          </div>
        </section>

        {/* Pricing — clean cards */}
        <section id="pricing" className="border-t border-white/[0.06]">
          <div className="max-w-6xl mx-auto px-6 py-20">
            <motion.div initial="hidden" whileInView="visible" viewport={{ once: true, margin: '-80px' }}>
              <motion.p variants={fadeUp} custom={0} className="text-xs font-medium uppercase tracking-widest text-neutral-500 mb-3">
                Pricing
              </motion.p>
              <motion.h2 variants={fadeUp} custom={1} className="text-2xl sm:text-3xl font-bold mb-3">
                Simple token-based pricing.
              </motion.h2>
              <motion.p variants={fadeUp} custom={2} className="text-neutral-500 text-sm max-w-md mb-12">
                Pay for what you use, not per request. Start free, upgrade when you need more capacity.
              </motion.p>
            </motion.div>

            <motion.div
              initial="hidden" whileInView="visible" viewport={{ once: true, margin: '-40px' }}
              className="grid sm:grid-cols-2 lg:grid-cols-4 gap-4"
            >
              {Object.entries(TIERS).map(([key, tier], i) => (
                <motion.div key={key} variants={fadeUp} custom={i}>
                  <Card
                    className={`h-full flex flex-col ${
                      tier.highlighted
                        ? 'border-white/20 bg-white/[0.03]'
                        : 'border-white/[0.06] bg-[#0a0a0a]'
                    }`}
                  >
                    {tier.highlighted && (
                      <div className="px-5 pt-4">
                        <span className="text-[10px] font-medium uppercase tracking-widest text-neutral-400">Popular</span>
                      </div>
                    )}
                    <CardHeader className={tier.highlighted ? 'pt-2' : ''}>
                      <CardTitle className="text-sm font-semibold">{tier.name}</CardTitle>
                      <div className="flex items-baseline gap-1 mt-1">
                        <span className="text-2xl font-bold tracking-tight">{tier.price}</span>
                        {tier.price !== '$0' && <span className="text-xs text-neutral-500">/mo</span>}
                      </div>
                      <p className="text-xs text-neutral-600 font-mono">
                        {formatTokens(tier.tokenLimit)} tokens/mo
                      </p>
                    </CardHeader>
                    <CardContent className="flex-1">
                      <ul className="space-y-2">
                        {tier.features.map((f) => (
                          <li key={f} className="flex items-start gap-2 text-xs text-neutral-400">
                            <Check className="w-3.5 h-3.5 mt-0.5 shrink-0 text-neutral-500" />
                            {f}
                          </li>
                        ))}
                      </ul>
                    </CardContent>
                    <CardFooter>
                      <Button
                        className={`w-full text-xs ${tier.highlighted ? 'bg-white text-black hover:bg-neutral-200' : 'border-white/10 text-neutral-300 hover:bg-white/5 hover:text-white'}`}
                        variant={tier.highlighted ? 'default' : 'outline'}
                        onClick={handleGetStarted}
                      >
                        {tier.price === '$0' ? 'Start Free' : 'Get Started'}
                      </Button>
                    </CardFooter>
                  </Card>
                </motion.div>
              ))}
            </motion.div>
          </div>
        </section>

        {/* CTA */}
        <section className="border-t border-white/[0.06] bg-[#0a0a0a]/50">
          <div className="max-w-6xl mx-auto px-6 py-20">
            <motion.div
              initial="hidden" whileInView="visible" viewport={{ once: true }}
              className="text-center max-w-md mx-auto"
            >
              <motion.div variants={fadeUp} custom={0}>
                <Image src="/mascot.png" alt="Trident AI" width={56} height={56} className="mx-auto mb-6 opacity-90 rounded-2xl" />
              </motion.div>
              <motion.h2 variants={fadeUp} custom={1} className="text-2xl sm:text-3xl font-bold mb-3">
                Ready to build?
              </motion.h2>
              <motion.p variants={fadeUp} custom={2} className="text-neutral-500 text-sm mb-8">
                Stop switching between tools. One prompt, five specialists.
              </motion.p>
              <motion.div variants={fadeUp} custom={3}>
                <Button onClick={handleGetStarted} className="bg-white text-black hover:bg-neutral-200 text-sm">
                  Launch Trident AI <ArrowRight className="ml-1.5 w-3.5 h-3.5" />
                </Button>
              </motion.div>
            </motion.div>
          </div>
        </section>
      </main>

      {/* Footer */}
      <footer className="border-t border-white/[0.06] py-6">
        <div className="max-w-6xl mx-auto px-6 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Image src="/logo.png" alt="Trident AI" width={600} height={540} quality={100} className="opacity-50 h-7 w-auto" />
            <span className="text-xs text-neutral-600">Trident AI</span>
          </div>
          <p className="text-xs text-neutral-700">Multi-agent AI for game developers</p>
        </div>
      </footer>
    </div>
  )
}