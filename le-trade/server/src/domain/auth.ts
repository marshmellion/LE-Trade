// Sign-in with the LocalExile account (the same one the game client uses): LE.trade reads LocalExile's own account and
// character databases, read-only, and checks the password the way LocalExile's AccountService.Login does:
//   PasswordHash      = Base64(PBKDF2-SHA256(password, Base64-decoded salt, 50 000 rounds, 32 bytes))
//   ClientDigestHash  = the same over HEX(SHA-256(UTF-16LE password)) (upper case), for accounts made by the real client
// Either one matching signs the player in. Nothing is ever written to LocalExile's files.
//
// A signed-in browser holds a random token (cookie), kept in LE.trade's own database; it may act as the account and as
// each of the account's characters (the Profiles of that account).
import { createHash, pbkdf2Sync, randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export interface StoredAccount { Id: string; Name: string; PasswordHash: string; PasswordSalt: string; ClientDigestHash?: string | null }
export interface GameCharacter { name: string; league: string; lastPlayed: string }
export interface GameAccount { id: string; name: string; characters: GameCharacter[] }

const ROUNDS = 50_000

const pbkdf2 = (secret: string, salt: string) => pbkdf2Sync(secret, Buffer.from(salt, 'base64'), ROUNDS, 32, 'sha256').toString('base64')
const same = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y) }

/** Whether `password` is the account's: its own hash, or the hash of the client's digest of it. */
export function passwordMatches(acc: Pick<StoredAccount, 'PasswordHash' | 'PasswordSalt' | 'ClientDigestHash'>, password: string): boolean {
  if (same(acc.PasswordHash, pbkdf2(password, acc.PasswordSalt))) return true
  if (!acc.ClientDigestHash) return false
  const digest = createHash('sha256').update(Buffer.from(password, 'utf16le')).digest('hex').toUpperCase()
  return same(acc.ClientDigestHash, pbkdf2(digest, acc.PasswordSalt))
}

/** LocalExile's accounts (data/auth.db) and characters (data/characters.db), read-only. */
export class GameAccounts {
  private auth: DatabaseSync | null = null
  private chars: DatabaseSync | null = null
  private readonly authFile: string
  private readonly charFile: string

  constructor(localExileDir: string) {
    this.authFile = join(localExileDir, 'data', 'auth.db')
    this.charFile = join(localExileDir, 'data', 'characters.db')
  }

  available(): boolean { return existsSync(this.authFile) && existsSync(this.charFile) }

  private open() {
    this.auth ??= new DatabaseSync(this.authFile, { readOnly: true })
    this.chars ??= new DatabaseSync(this.charFile, { readOnly: true })
    return { auth: this.auth, chars: this.chars }
  }

  /** The stored account with this account name, or the account of the character with this name (case does not matter). */
  stored(nameOrCharacter: string): StoredAccount | null {
    const { auth, chars } = this.open()
    let row = auth.prepare('SELECT account FROM accounts WHERE name = ?').get(nameOrCharacter) as { account: string } | undefined
    if (!row) {
      const c = chars.prepare('SELECT account_id FROM account_characters WHERE name = ?').get(nameOrCharacter) as { account_id: string } | undefined
      if (c) row = auth.prepare('SELECT account FROM accounts WHERE id = ?').get(c.account_id) as { account: string } | undefined
    }
    return row ? (JSON.parse(row.account) as StoredAccount) : null
  }

  account(nameOrCharacter: string): GameAccount | null {
    const s = this.stored(nameOrCharacter)
    return s ? this.withCharacters(s) : null
  }

  /** The account when the password is right, else null. */
  verify(nameOrCharacter: string, password: string): GameAccount | null {
    const s = this.stored(nameOrCharacter)
    return s && passwordMatches(s, password) ? this.withCharacters(s) : null
  }

  private withCharacters(s: StoredAccount): GameAccount {
    const rows = this.open().chars.prepare('SELECT name, league, last_played_utc FROM account_characters WHERE account_id = ? ORDER BY last_played_utc DESC')
      .all(s.Id) as { name: string; league: string; last_played_utc: string }[]
    return { id: s.Id, name: s.Name, characters: rows.map(r => ({ name: r.name, league: r.league, lastPlayed: r.last_played_utc })) }
  }
}

/** The Profiles an account may act as: its name and its characters' names (lower case). */
export const profilesOf = (a: GameAccount) => new Set([a.name, ...a.characters.map(c => c.name)].map(n => n.toLowerCase()))

/** Signed-in browsers: token -> account name, in LE.trade's database (30 days, renewed on use). */
export class AuthSessions {
  static readonly TTL_MS = 30 * 86_400_000

  constructor(private db: DatabaseSync) {
    db.exec('CREATE TABLE IF NOT EXISTS auth_sessions (token TEXT PRIMARY KEY, account TEXT NOT NULL, created INTEGER NOT NULL, seen INTEGER NOT NULL)')
  }

  create(account: string, now = Date.now()): string {
    const token = randomBytes(32).toString('base64url')
    this.db.prepare('INSERT INTO auth_sessions (token, account, created, seen) VALUES (?, ?, ?, ?)').run(token, account, now, now)
    return token
  }

  /** The account of a token still valid, renewing it. */
  account(token: string | undefined, now = Date.now()): string | null {
    if (!token) return null
    const r = this.db.prepare('SELECT account, seen FROM auth_sessions WHERE token = ?').get(token) as { account: string; seen: number } | undefined
    if (!r) return null
    if (now - r.seen > AuthSessions.TTL_MS) { this.end(token); return null }
    if (now - r.seen > 60_000) this.db.prepare('UPDATE auth_sessions SET seen = ? WHERE token = ?').run(now, token)
    return r.account
  }

  end(token: string): void { this.db.prepare('DELETE FROM auth_sessions WHERE token = ?').run(token) }
}
