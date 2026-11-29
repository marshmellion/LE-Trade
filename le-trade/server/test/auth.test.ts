// Sign-in with the LocalExile account (domain/auth.ts): the password check matches LocalExile's AccountService
// (reference hashes made with .NET's Rfc2898DeriveBytes.Pbkdf2 exactly as AccountService.Hash/DigestHash do), and
// sessions expire.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { AuthSessions, passwordMatches, profilesOf } from '../src/domain/auth.ts'

const SALT = 'bGUtdHJhZGUtdGVzdC1zYWx0LTE2'
const PASSWORD = 'Gëheim pass 42'
const HASH = 'od4umXxLwLdpu6rakaveCJhbxL3DNMvfI4/H+ryeIYc='
const DIGEST_HASH = '7peIF1raj/QgPvXKw8Y8mDSJ1smfpgmDgDKC+/DtmoU='

test('the password is checked as LocalExile does: its own hash or the hash of the client digest', () => {
  assert.ok(passwordMatches({ PasswordHash: HASH, PasswordSalt: SALT }, PASSWORD))
  assert.equal(passwordMatches({ PasswordHash: HASH, PasswordSalt: SALT }, 'wrong'), false)
  assert.equal(passwordMatches({ PasswordHash: HASH, PasswordSalt: SALT }, PASSWORD.toLowerCase()), false, 'case matters')
  // An account whose password was changed by the real client keeps only the digest hash (PasswordHash is random).
  const rotated = { PasswordHash: 'cmFuZG9tLXNlbnRpbmVs', PasswordSalt: SALT, ClientDigestHash: DIGEST_HASH }
  assert.ok(passwordMatches(rotated, PASSWORD))
  assert.equal(passwordMatches(rotated, 'wrong'), false)
})

test('a session holds its account, is renewed on use and ends after 30 days unused or on logout', () => {
  const s = new AuthSessions(new DatabaseSync(':memory:'))
  const t0 = 1_000_000_000_000
  const token = s.create('Alex', t0)
  assert.equal(s.account(token, t0 + 1000), 'Alex')
  assert.equal(s.account('nope', t0), null)
  assert.equal(s.account(token, t0 + 29 * 86_400_000), 'Alex', 'renewed')
  assert.equal(s.account(token, t0 + 58 * 86_400_000), 'Alex', 'still within 30 days of the last use')
  assert.equal(s.account(token, t0 + 89 * 86_400_000), null, 'expired')
  const other = s.create('Bea', t0)
  s.end(other)
  assert.equal(s.account(other, t0), null)
})

test('an account acts as itself and as each of its characters', () => {
  const p = profilesOf({ id: 'x', name: 'Alex', characters: [{ name: 'MarketTest', league: 'Standard', lastPlayed: '' }] })
  assert.ok(p.has('alex') && p.has('markettest'))
  assert.equal(p.has('bea'), false)
})
