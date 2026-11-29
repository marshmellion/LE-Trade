// What both pages share: the active Profile (the player name, kept in localStorage), the market state
// (League Phase, rates) and the Profile's wallet and sales, polled from the server; plus toasts.
import { reactive } from 'vue'
import { api, auth, profileUrl, type LeState, type Profile } from './api'

const KEY = 'le.profile'
export const PROFILE_RE = /^[A-Za-z0-9_\- ]{1,32}$/

function readProfile(): string {
  const fromUrl = new URLSearchParams(location.search).get('profile')
  if (fromUrl && PROFILE_RE.test(fromUrl)) { saveProfile(fromUrl); return fromUrl }
  try { return localStorage.getItem(KEY) || '' } catch { return '' }
}
function saveProfile(v: string) { try { localStorage.setItem(KEY, v) } catch { /* private mode */ } }

export interface Toast { id: number; text: string; kind: 'success' | 'error' | 'info' }

export const session = reactive({
  profile: readProfile(),
  /** Signed in as the character in game on this machine (auto login); then the name is not changed by hand. */
  fromGame: false,
  /** Sign-in with the LocalExile account is on (game mode): a Profile is one of the signed-in account's characters. */
  auth: false,
  /** The signed-in LocalExile account and the Profiles it may use (its characters, then itself). */
  account: null as string | null,
  profiles: [] as string[],
  /** The sign-in dialog (LoginDialog.vue) is open. */
  loginOpen: false,
  state: null as LeState | null,
  data: null as Profile | null,
  toasts: [] as Toast[],
})

let toastId = 0
export function toast(text: string, kind: Toast['kind'] = 'success', ms = 3500) {
  const t = { id: ++toastId, text, kind }
  session.toasts.push(t)
  setTimeout(() => { session.toasts.splice(session.toasts.indexOf(t), 1) }, ms)
}

/** Asks for the player name; false when cancelled or invalid. With sign-in on, opens the sign-in dialog instead. */
export function chooseProfile(): boolean {
  if (session.auth) { session.loginOpen = true; return !!session.profile }
  if (session.fromGame) { toast(`Signed in as ${session.profile}, your character in game on this computer`, 'info'); return true }
  const name = (prompt('Character name (profile):', session.profile) || '').trim()
  if (!PROFILE_RE.test(name)) {
    if (name) toast('Use 1–32 letters, digits, spaces, "-" or "_"', 'error')
    return false
  }
  session.profile = name
  saveProfile(name)
  void refresh()
  return true
}
export const ensureProfile = () => !!session.profile || chooseProfile()

const loginWaiters: ((ok: boolean) => void)[] = []
auth.onUnauthorized = () => { if (session.auth && !session.loginOpen) session.loginOpen = true }
/** Resolves true once there is a Profile: at once, after signing in (sign-in on), or after a name is given (off). */
export async function requireProfile(): Promise<boolean> {
  await ready
  if (session.profile) return true
  if (!session.auth) return chooseProfile()
  session.loginOpen = true
  return new Promise(res => loginWaiters.push(res))
}
/** The sign-in dialog closed: signed in (a Profile now) or not. */
export function loginClosed(): void {
  session.loginOpen = false
  const ok = !!session.profile
  for (const w of loginWaiters.splice(0)) w(ok)
}

/** Use one of the signed-in account's characters (or the account itself). */
export function useProfile(name: string): void {
  if (session.profile === name) return
  session.profile = name
  saveProfile(name)
  const url = new URL(location.href)
  if (url.searchParams.has('profile')) { url.searchParams.set('profile', name); location.replace(url.toString()); return }
  void refresh()
}

export interface WhoAmI {
  game: boolean; auth: boolean; inGame: { character: string; account: string; league: string }[]
  account: string | null; profiles: string[]; characters: { name: string; league: string; lastPlayed: string }[]
}
/** Applies what the server says about this browser (whoami, login). */
function applyWho(r: WhoAmI) {
  session.auth = r.auth
  session.account = r.account
  session.profiles = r.profiles
}

export async function login(name: string, password: string): Promise<void> {
  const r = await api<WhoAmI & { profile: string }>('POST', '/api/le/login', { name, password })
  applyWho({ ...r, game: true, auth: true, inGame: [] })
  useProfile(r.profile)
  toast(`Logged in as ${r.profile}`)
}
export async function logout(): Promise<void> {
  await api('POST', '/api/le/logout', {})
  session.account = null; session.profiles = []; session.profile = ''; session.fromGame = false; session.data = null
  saveProfile('')
  location.href = '/trade'
}

const salesListeners: (() => void)[] = []
/** Called after new sales were announced (the inventory page reloads its stash then). */
export const onSales = (f: () => void) => { salesListeners.push(f) }

/** Toasts for Listings sold since the last look, remembered per Profile so a sale is announced once. */
function announceSales(p: Profile) {
  const key = `le.lastSale.${p.name}`
  let last = 0
  try { last = Number(localStorage.getItem(key) || 0) } catch { /* ignore */ }
  const fresh = (p.sales || []).filter(s => s.at > last)
  if (!fresh.length) return
  try { localStorage.setItem(key, String(fresh[0].at)) } catch { /* ignore */ }
  if (!last) return // first visit: no flood of old sales
  for (const s of fresh.slice(0, 3).reverse()) toast(`Sold: ${s.item} for ${s.price.amount} ${s.price.currency}`)
  if (fresh.length > 3) toast(`${fresh.length - 3} more items sold`)
  salesListeners.forEach(f => f())
}

/**
 * Auto login: the character in game on this computer (the LE.trade server matches this browser's address with the game
 * client's). It wins over a name typed earlier and follows a change of character; a page showing a Profile in its address
 * reloads for the new one. No game here: the name typed by hand stays (chooseProfile).
 */
async function autoLogin(): Promise<void> {
  let who: WhoAmI
  try { who = await api<WhoAmI>('GET', '/api/le/whoami') } catch { return }
  applyWho(who)
  const here = who.inGame.map(c => c.character)
  session.fromGame = here.length > 0
  // Signed in (sign-in on) without a game here: keep the Profile if it is the account's, else its last played character.
  if (!here.length && session.auth) {
    const mine = who.profiles.find(p => p.toLowerCase() === session.profile.toLowerCase())
    if (mine) return
    const next = who.profiles[0] ?? ''
    if (!next) { session.profile = ''; saveProfile(''); return }
    here.push(next)
  }
  if (!here.length || here.some(c => c.toLowerCase() === session.profile.toLowerCase())) return
  const name = here[0]
  const before = session.profile
  session.profile = name
  saveProfile(name)
  const url = new URL(location.href)
  if (url.searchParams.has('profile') && before) { url.searchParams.set('profile', name); location.replace(url.toString()) }
}
/** Resolves once the auto login has had its first look (pages wait for it before asking for a name). */
export const ready: Promise<void> = autoLogin()

export async function refresh(): Promise<void> {
  try {
    await autoLogin()
    const jobs: Promise<unknown>[] = [api<LeState>('GET', '/api/le/state').then(s => { session.state = s })]
    if (session.profile) jobs.push(api<Profile>('GET', profileUrl(session.profile)).then(d => { session.data = d; announceSales(d) }))
    else session.data = null
    await Promise.all(jobs)
  } catch { /* server restarting */ }
}

let timer = 0
export function startPolling(ms = 5000) {
  void refresh()
  clearInterval(timer)
  timer = window.setInterval(refresh, ms)
}


export function ago(t: number | string): string {
  const m = (Date.now() - new Date(t).getTime()) / 60000
  if (m < 1) return 'just now'
  if (m < 60) return `${Math.round(m)} minute${Math.round(m) === 1 ? '' : 's'} ago`
  if (m < 1440) return `${Math.round(m / 60)} hour${Math.round(m / 60) === 1 ? '' : 's'} ago`
  const d = Math.round(m / 1440)
  return d === 1 ? 'yesterday' : `${d} days ago`
}
