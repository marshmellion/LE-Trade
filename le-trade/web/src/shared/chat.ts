// Market chat state shared by the chat window (ChatDock.vue) and whatever opens a conversation (a listing's "Message"):
// the messages seen so far, the conversations with unread counts, who is online. Polled every 2 s while a Profile is set.
import { reactive } from 'vue'
import { api, ApiError } from './api'
import { session, toast } from './session'

export interface ChatMessage { id: number; channel: string; from: string; to: string | null; text: string; at: number }
export interface Conversation { channel: string; with: string | null; last: ChatMessage | null; unread: number }

export const GLOBAL = 'global'
const POLL_MS = 2000
const UI = 'le.chat.ui'

function readUi(): { open: boolean; channel: string } {
  try { return { open: false, channel: GLOBAL, ...(JSON.parse(localStorage.getItem(UI) || '{}') as object) } } catch { return { open: false, channel: GLOBAL } }
}

export const chat = reactive({
  ...readUi(),
  /** Name of a DM that has no message yet (opened from a listing or by name). */
  draftWith: null as string | null,
  messages: [] as ChatMessage[],
  conversations: [] as Conversation[],
  online: [] as string[],
  profile: '',
  lastId: 0,
})

export function saveUi() { try { localStorage.setItem(UI, JSON.stringify({ open: chat.open, channel: chat.channel })) } catch { /* private mode */ } }

export const dmChannel = (a: string, b: string) => 'dm:' + [a.toLowerCase(), b.toLowerCase()].sort().join('|')
const url = (rest = '') => `/api/le/chat/${encodeURIComponent(session.profile)}${rest}`

/** Opens the chat window on a DM with `name`. */
export function openDm(name: string) {
  if (!session.profile) { toast('Choose a profile first', 'info'); return }
  if (name.toLowerCase() === session.profile.toLowerCase()) { toast('That is you', 'info'); return }
  chat.channel = dmChannel(session.profile, name)
  chat.draftWith = name
  chat.open = true
  saveUi()
}

export async function poll(): Promise<void> {
  if (!session.profile) return
  // A new Profile (signed in from the game, or chosen): start over.
  if (chat.profile !== session.profile) { chat.profile = session.profile; chat.messages = []; chat.lastId = 0 }
  try {
    const r = await api<{ messages: ChatMessage[]; conversations: Conversation[]; online: string[] }>('GET', url(`?after=${chat.lastId}`))
    if (chat.profile !== session.profile) return
    if (r.messages.length) {
      const known = new Set(chat.messages.map(m => m.id))
      chat.messages.push(...r.messages.filter(m => !known.has(m.id)))
      if (chat.messages.length > 2000) chat.messages.splice(0, chat.messages.length - 2000)
      chat.lastId = Math.max(chat.lastId, ...r.messages.map(m => m.id))
    }
    chat.conversations = r.conversations
    chat.online = r.online
    if (chat.open) await markRead()
  } catch { /* server restarting */ }
}

/** The open channel is read up to its newest message. */
export async function markRead(): Promise<void> {
  const conv = chat.conversations.find(c => c.channel === chat.channel)
  if (!conv?.unread || !conv.last) return
  conv.unread = 0
  try { await api('POST', url('/read'), { channel: chat.channel, id: conv.last.id }) } catch { /* next poll */ }
}

export async function send(text: string): Promise<boolean> {
  const to = chat.channel === GLOBAL ? null : (chat.conversations.find(c => c.channel === chat.channel)?.with ?? chat.draftWith)
  try {
    await api('POST', url(), { to, text })
    await poll()
    return true
  } catch (e) {
    toast(e instanceof ApiError || e instanceof Error ? e.message : 'not sent', 'error')
    return false
  }
}

export const unreadTotal = () => chat.conversations.reduce((s, c) => s + c.unread, 0)

let timer = 0
export function startChat() {
  void poll()
  clearInterval(timer)
  timer = window.setInterval(() => void poll(), POLL_MS)
}
