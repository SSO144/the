'use client'

import { useAppStore } from '@/lib/store'
import { LandingPage } from '@/components/landing'
import { ChatView } from '@/components/chat-view'

export default function Home() {
  const view = useAppStore((s) => s.view)

  if (view === 'chat') return <ChatView />
  return <LandingPage />
}