'use client'

import { useState, useRef } from 'react'
import { HONEYPOT_FIELD } from '@/lib/bot-defense'

// Inline email capture — drops into blog posts or pillar pages
// Collects name + email + timeline, posts to /api/lead/
export default function InlineCapture() {
  const [status, setStatus] = useState<'idle' | 'sending' | 'sent' | 'error'>('idle')

  // When this form mounted. The server rejects submissions filled in under
  // three seconds, which no human does.
  const renderedAt = useRef(Date.now())

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    setStatus('sending')

    const form = e.currentTarget
    const data = new FormData(form)

    try {
      const res = await fetch('/api/lead/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: data.get('name'),
          email: data.get('email'),
          phone: '',
          message: 'Inline capture — requested relocation guide',
          timeline: data.get('timeline'),
          /*
           * This used to send turnstileToken: 'BYPASS_FOR_INTERNAL_TEST',
           * a string the API accepted as a valid token. It was a published
           * password that disabled bot protection on every page carrying
           * this form. The server now runs its own checks instead, see
           * lib/bot-defense.ts.
           */
          [HONEYPOT_FIELD]: data.get(HONEYPOT_FIELD) || '',
          renderedAt: renderedAt.current,
        }),
      })
      if (!res.ok) throw new Error()
      setStatus('sent')
      form.reset()
    } catch {
      setStatus('error')
    }
  }

  if (status === 'sent') {
    return (
      <div className="my-8 p-6 bg-green-50 border border-green-200 rounded-xl text-center">
        <p className="font-display font-bold text-green-800 text-lg">You&apos;re in!</p>
        <p className="text-sm text-green-700 mt-1">Barrett will be in touch shortly with your personalized relocation info.</p>
      </div>
    )
  }

  return (
    <div className="my-8 p-6 bg-brand-sand border border-gray-200 rounded-xl">
      <h3 className="font-display font-bold text-brand-navy text-lg mb-1">
        Free Tampa Bay Relocation Guide
      </h3>
      <p className="text-sm text-brand-slate mb-4">
        Get personalized neighborhood recommendations, cost comparisons, and insider tips from Barrett Henry — 23+ years of real estate experience.
      </p>
      <form onSubmit={handleSubmit} className="relative flex flex-col sm:flex-row gap-2">
        {/* Honeypot. Hidden from people and screen readers; bots fill it. */}
        <div aria-hidden="true" className="absolute left-[-9999px] top-[-9999px] h-0 w-0 overflow-hidden">
          <label htmlFor="inline-company">Company (leave blank)</label>
          <input id="inline-company" name={HONEYPOT_FIELD} type="text" tabIndex={-1} autoComplete="off" defaultValue="" />
        </div>
        <input name="name" type="text" required placeholder="Your name" className="flex-1 px-3 py-2.5 rounded-lg border border-gray-300 text-sm focus:border-brand-blue focus:outline-none" />
        <input name="email" type="email" required placeholder="Email address" className="flex-1 px-3 py-2.5 rounded-lg border border-gray-300 text-sm focus:border-brand-blue focus:outline-none" />
        <select name="timeline" className="px-3 py-2.5 rounded-lg border border-gray-300 text-sm focus:border-brand-blue focus:outline-none">
          <option value="Just researching">Timeline?</option>
          <option value="1-3 months">1–3 months</option>
          <option value="3-6 months">3–6 months</option>
          <option value="6-12 months">6–12 months</option>
        </select>
        <button type="submit" disabled={status === 'sending'} className="px-5 py-2.5 bg-brand-blue text-white font-semibold text-sm rounded-lg hover:bg-blue-600 transition-colors whitespace-nowrap disabled:opacity-50">
          {status === 'sending' ? 'Sending...' : 'Get Free Guide →'}
        </button>
      </form>
      {status === 'error' && <p className="text-red-500 text-xs mt-2">Something went wrong. Call (813) 733-7907 directly.</p>}
    </div>
  )
}
