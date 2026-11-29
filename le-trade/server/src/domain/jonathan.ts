// Jonathan Rogers, a market bot with opinions: the first time a player's net worth (Wealth page, domain/wealth.ts)
// reaches one Mirror of Kalandra, he sends them a DM in the market chat. Once per owner (account and league, or
// simulated Profile), ever. He does not read replies.
import type { Chat } from './chat.ts'
import type { WealthReport } from './wealth.ts'

export const JONATHAN = 'Jonathan Rogers'
export const JONATHAN_LINES = [
  'Hello\nYou know that this is Illegal?',
  'Hello\nim gonna sue you!',
  'Why would you even play offline?!?!',
]

/** Sends one of his lines to the report's character (the name a player is signed in as). */
export function jonathanOnFirstMirror(chat: Chat, r: WealthReport, random = Math.random): void {
  const line = JONATHAN_LINES[Math.floor(random() * JONATHAN_LINES.length) % JONATHAN_LINES.length]
  chat.say(JONATHAN, r.character, line)
}
