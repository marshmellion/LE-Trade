<script setup lang="ts">
// The market chat window (shared/chat.ts), on every page: a "Chat" button in the bottom-right corner with the unread
// count; open, the conversations on the left (Global, then DMs, newest first; a dot when the other side is online) and
// the open conversation on the right. A name in the global channel opens a DM with them; "New" starts one by name.
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { chat, dmChannel, GLOBAL, markRead, openDm, saveUi, send, startChat, unreadTotal } from './chat'
import { PROFILE_RE, requireProfile, session, toast } from './session'

const text = ref('')
const sending = ref(false)
const list = ref<HTMLElement>()
const input = ref<HTMLTextAreaElement>()

const online = computed(() => new Set(chat.online.map(n => n.toLowerCase())))
/** Conversations to show: the server's, plus a DM opened that has no message yet. */
const conversations = computed(() => {
  const c = [...chat.conversations]
  if (chat.draftWith && session.profile && !c.some(x => x.channel === chat.channel) && chat.channel !== GLOBAL)
    c.splice(1, 0, { channel: chat.channel, with: chat.draftWith, last: null, unread: 0 })
  if (!c.some(x => x.channel === GLOBAL)) c.unshift({ channel: GLOBAL, with: null, last: null, unread: 0 })
  return c
})
const current = computed(() => conversations.value.find(c => c.channel === chat.channel) ?? conversations.value[0])
const shown = computed(() => chat.messages.filter(m => m.channel === (current.value?.channel ?? GLOBAL)))
const title = computed(() => (current.value?.channel === GLOBAL ? 'Global' : current.value?.with ?? ''))
const unread = computed(() => unreadTotal())

function select(channel: string) { chat.channel = channel; saveUi(); void markRead(); void scrollDown(true); input.value?.focus() }
function toggle() {
  chat.open = !chat.open
  saveUi()
  if (chat.open) { void markRead(); void scrollDown(true); void nextTick(() => input.value?.focus()) }
}
function newDm() {
  const name = (prompt('Message whom? (profile name)') || '').trim()
  if (!name) return
  if (!PROFILE_RE.test(name)) { toast('Use 1–32 letters, digits, spaces, "-" or "_"', 'error'); return }
  openDm(name)
}
function nameClick(name: string) { if (session.profile && name.toLowerCase() !== session.profile.toLowerCase()) openDm(name) }

async function submit() {
  const t = text.value.trim()
  if (!t || sending.value) return
  sending.value = true
  if (await send(t)) { text.value = ''; void scrollDown(true) }
  sending.value = false
}
function key(e: KeyboardEvent) { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void submit() } }

/** Keeps the newest message in view when the reader is at the bottom (or always, when asked). */
async function scrollDown(always = false) {
  const el = list.value
  const atBottom = !el || el.scrollHeight - el.scrollTop - el.clientHeight < 60
  await nextTick()
  if (list.value && (always || atBottom)) list.value.scrollTop = list.value.scrollHeight
}
watch(() => shown.value.length, () => void scrollDown())

const time = (t: number) => {
  const d = new Date(t)
  return Date.now() - t < 86_400_000 ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : d.toLocaleDateString([], { month: 'short', day: 'numeric' })
}
const isMe = (name: string) => name.toLowerCase() === session.profile.toLowerCase()
const otherOnline = (c: { with: string | null }) => !!c.with && online.value.has(c.with.toLowerCase())

onMounted(() => { startChat(); if (chat.open) void scrollDown(true) })
</script>

<template>
  <div class="chat-dock">
    <button v-if="!chat.open" type="button" class="chat-fab" title="Market chat" @click="toggle">
      Chat<span v-if="unread" class="chat-badge">{{ unread > 99 ? '99+' : unread }}</span>
    </button>
    <section v-else class="chat-win" aria-label="Market chat">
      <header class="chat-head">
        <span class="chat-title">Market Chat</span>
        <span class="chat-online">{{ chat.online.length }} online</span>
        <button type="button" class="chat-x" title="Close" @click="toggle">&times;</button>
      </header>
      <div v-if="!session.profile" class="chat-empty">
        <p>{{ session.auth ? 'Log in to chat.' : 'Choose a profile to chat.' }}</p>
        <button type="button" class="btn btn-brown" @click="requireProfile()">{{ session.auth ? 'Log in' : 'Choose profile' }}</button>
      </div>
      <div v-else class="chat-body">
        <nav class="chat-convs">
          <button v-for="c in conversations" :key="c.channel" type="button" class="chat-conv" :class="{ active: c.channel === current?.channel }" @click="select(c.channel)">
            <span v-if="c.channel !== GLOBAL" class="chat-dot" :class="{ on: otherOnline(c) }" :title="otherOnline(c) ? 'Online' : 'Offline'" />
            <span class="chat-conv-name">{{ c.channel === GLOBAL ? 'Global' : c.with }}</span>
            <span v-if="c.unread" class="chat-badge">{{ c.unread }}</span>
          </button>
          <button type="button" class="chat-conv chat-new" title="Message a player by name" @click="newDm">+ New</button>
        </nav>
        <div class="chat-main">
          <div class="chat-sub">{{ title }}<span v-if="current?.channel !== GLOBAL && current" class="chat-dim"> · {{ otherOnline(current) ? 'online' : 'offline, reads it later' }}</span></div>
          <div ref="list" class="chat-list">
            <div v-for="m in shown" :key="m.id" class="chat-msg" :class="{ mine: isMe(m.from) }">
              <span class="chat-time">{{ time(m.at) }}</span>
              <a v-if="current?.channel === GLOBAL" href="#" class="chat-from" :title="isMe(m.from) ? '' : `Message ${m.from}`" @click.prevent="nameClick(m.from)">{{ m.from }}</a><span v-else class="chat-from">{{ m.from }}</span>:
              <span class="chat-text">{{ m.text }}</span>
            </div>
            <div v-if="!shown.length" class="chat-dim chat-none">{{ current?.channel === GLOBAL ? 'No messages yet. Say hello to the market.' : `No messages with ${title} yet.` }}</div>
          </div>
          <form class="chat-form" @submit.prevent="submit">
            <textarea ref="input" v-model="text" class="field chat-input" rows="2" maxlength="500" :placeholder="current?.channel === GLOBAL ? 'Message everyone' : `Message ${title}`" @keydown="key" />
            <button type="submit" class="btn btn-small" :disabled="sending || !text.trim()">Send</button>
          </form>
        </div>
      </div>
    </section>
  </div>
</template>

<style>
.chat-dock { position: fixed; right: 16px; bottom: 16px; z-index: 700; }
.chat-fab {
  display: flex; align-items: center; gap: 8px; padding: 8px 18px; color: var(--text-light);
  font: 600 16px var(--font-title); letter-spacing: 0.08em;
  background: linear-gradient(180deg, #3a2c16, #1a130a); border: 1px solid #6b5a3a; box-shadow: 0 4px 18px rgba(0, 0, 0, 0.8);
}
.chat-fab:hover { filter: brightness(1.2); }
.chat-badge { min-width: 18px; padding: 0 5px; color: #fff; background: #b02a2a; border-radius: 9px; font: bold 11px/18px var(--font-body); text-align: center; letter-spacing: 0; }
.chat-win {
  display: flex; flex-direction: column; width: 440px; height: 480px; max-width: calc(100vw - 32px); max-height: calc(100vh - 32px);
  border: 1px solid #4a3f2c; background: linear-gradient(180deg, #17130d, #0b0907);
  box-shadow: inset 0 0 0 3px #000, inset 0 0 0 4px #2c2519, 0 8px 30px rgba(0, 0, 0, 0.85);
}
.chat-head { display: flex; align-items: center; gap: 10px; padding: 5px 10px; background: linear-gradient(180deg, #3a2c16, #1a130a); border-bottom: 1px solid #6b5a3a; }
.chat-title { color: var(--text-light); font: 600 17px var(--font-title); letter-spacing: 0.08em; }
.chat-online { color: #4dc64d; font-size: 11px; }
.chat-x { margin-left: auto; padding: 0 4px; color: var(--text); background: none; border: 0; font-size: 22px; line-height: 1; }
.chat-x:hover { color: var(--text-light); }
.chat-empty { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px; flex: 1; color: #8b7a5e; font-family: var(--font-caps); font-size: 16px; }
.chat-body { display: flex; flex: 1; min-height: 0; }
.chat-convs { display: flex; flex-direction: column; width: 124px; overflow-y: auto; border-right: 1px solid #2c2519; }
.chat-conv {
  display: flex; align-items: center; gap: 5px; padding: 6px 8px; color: var(--text); background: none; border: 0; border-bottom: 1px solid #1f1a12;
  font: 14px var(--font-caps); text-align: left;
}
.chat-conv:hover { background: rgba(90, 56, 6, 0.3); }
.chat-conv.active { color: #fff; background: rgba(90, 56, 6, 0.55); }
.chat-conv-name { flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.chat-new { color: #4aa3df; }
.chat-dot { flex: none; width: 7px; height: 7px; border-radius: 50%; background: #444; }
.chat-dot.on { background: #4dc64d; box-shadow: 0 0 5px #4dc64d; }
.chat-main { display: flex; flex-direction: column; flex: 1; min-width: 0; }
.chat-sub { padding: 5px 8px; color: var(--text-light); font: 15px var(--font-caps); border-bottom: 1px solid #1f1a12; }
.chat-list { flex: 1; overflow-y: auto; padding: 6px 8px; font-size: 12px; line-height: 1.45; }
.chat-msg { margin-bottom: 3px; color: var(--text-bright); overflow-wrap: anywhere; }
.chat-time { margin-right: 5px; color: #5e5545; font-size: 10px; }
.chat-from { color: #e8c547; font-weight: bold; }
.chat-msg.mine .chat-from { color: #4aa3df; }
.chat-text { white-space: pre-wrap; }
.chat-dim { color: #7f735e; }
.chat-none { padding: 20px 4px; text-align: center; }
.chat-form { display: flex; align-items: flex-end; gap: 6px; padding: 6px 8px; border-top: 1px solid #2c2519; }
.chat-input { flex: 1; height: auto; min-height: 40px; resize: none; font: 13px var(--font-body); }
@media (max-width: 520px) {
  .chat-dock { right: 8px; bottom: 8px; }
  .chat-convs { width: 96px; }
}
</style>
