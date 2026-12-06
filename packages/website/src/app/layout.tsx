import type { Metadata } from 'next'
import type { CSSProperties } from 'react'
import { Inter, JetBrains_Mono } from 'next/font/google'
import './globals.css'
import './snowfall.css'
import { ThemeProvider } from '@/components/ThemeProvider'
import { SiteHeader } from '@/components/SiteHeader'
import TooltipProvider from '@/components/TooltipProvider'
import { AuthProvider } from '@/lib/auth'
import { authHintScript } from '@/lib/auth-hint'
import { Analytics } from '@vercel/analytics/next'

const inter = Inter({
  subsets: ['latin'],
  display: 'swap',
  variable: '--font-sans',
})

const jetbrains = JetBrains_Mono({
  subsets: ['latin'],
  display: 'swap',
  variable: '--font-mono',
})

export const metadata: Metadata = {
  // Canonical production origin — makes Open Graph / Twitter image + URL
  // metadata resolve to absolute links when the site is shared.
  metadataBase: new URL('https://sg-club.vercel.app'),
  title: 'The Giveaways Club Analytics',
  description: 'Analytics dashboard for The Giveaways Club SteamGifts group.',
}

export default function RootLayout({
  children,
}: {
  children: React.ReactNode
}) {
  return (
    <html
      lang="en"
      suppressHydrationWarning
      className={`${inter.variable} ${jetbrains.variable}`}
    >
      <body className="min-h-screen bg-background font-sans text-foreground antialiased">
        <script dangerouslySetInnerHTML={{ __html: "if (new Date().getMonth() === 11) document.documentElement.dataset.season = 'christmas'" }} />
        <script dangerouslySetInnerHTML={{ __html: authHintScript }} />
        <ThemeProvider
          attribute="data-theme"
          defaultTheme="dark"
          enableSystem={false}
          disableTransitionOnChange
        >
          <AuthProvider>
            <TooltipProvider>
              <SiteHeader />
              <main className="mx-auto w-full max-w-screen-2xl px-4 py-6 sm:px-6 lg:px-8">
                {children}
              </main>
            </TooltipProvider>
          </AuthProvider>
        </ThemeProvider>
        <div className="snowfall" aria-hidden="true">
          {Array.from({ length: 24 }, (_, index) => (
            <span
              key={index}
              style={{
                '--flake-left': `${(index * 37) % 100}%`,
                '--flake-size': `${2 + index % 3}px`,
                '--flake-duration': `${16 + (index * 7) % 13}s`,
                '--flake-delay': `-${(index * 11) % 27}s`,
                '--flake-drift': `${(index % 2 === 0 ? 1 : -1) * (10 + index % 5 * 4)}px`,
                '--flake-sway-duration': `${3 + index % 4}s`,
                '--flake-opacity': 0.35 + (index % 3) * 0.12,
              } as CSSProperties}
            />
          ))}
        </div>
        <Analytics />
      </body>
    </html>
  )
}
