// Market chat (domain/chat.ts): global channel and DMs, who reads what, unread counts, names without case, flood guard.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { Chat, ChatError, GLOBAL, dmChannel } from '../src/domain/chat.ts'

const fresh = () => new Chat(new DatabaseSync(':memory:'))

test('global messages reach everyone, a DM only its two sides', () => {
  const c = fresh()
  const t = 1_000_000
  c.post('Alex', { text: 'wtb mageblood' }, t)
  c.post('Bea', { to: 'alex', text: 'I have one' }, t + 20_000)
  c.post('Cid', { to: 'Dan', text: 'secret' }, t + 40_000)
  const alex = c.messages('ALEX')
  assert.deepEqual(alex.map(m => m.text), ['wtb mageblood', 'I have one'], 'names compare without case')
  assert.deepEqual(c.messages('Cid').map(m => m.text), ['wtb mageblood', 'secret'])
  assert.equal(alex[1].channel, dmChannel('Bea', 'Alex'))
  assert.deepEqual(c.messages('Alex', alex[0].id).map(m => m.text), ['I have one'], 'after an id: only newer ones')
})

test('a name that only shares a prefix does not read another DM', () => {
  const c = fresh()
  c.post('Al', { to: 'Bo', text: 'for Al and Bo' })
  assert.deepEqual(c.messages('Al|x').map(m => m.text), [])
  assert.deepEqual(c.messages('A').map(m => m.text), [])
})

test('unread counts per conversation, own messages are read, reading never moves back', () => {
  const c = fresh()
  let t = 1_000_000
  const g = c.post('Bea', { text: 'hi all' }, t += 20_000)
  c.post('Bea', { to: 'Alex', text: 'psst' }, t += 20_000)
  const dm = c.post('Bea', { to: 'Alex', text: 'psst 2' }, t += 20_000)
  let conv = c.conversations('Alex')
  assert.equal(conv[0].channel, GLOBAL)
  assert.equal(conv[0].unread, 1)
  const d = conv.find(x => x.channel !== GLOBAL)!
  assert.equal(d.with, 'Bea')
  assert.equal(d.unread, 2)
  assert.equal(c.conversations('Bea').find(x => x.channel !== GLOBAL)!.unread, 0, 'what I wrote is read')
  c.markRead('alex', d.channel, dm.id)
  c.markRead('alex', d.channel, g.id)
  conv = c.conversations('Alex')
  assert.equal(conv.find(x => x.channel !== GLOBAL)!.unread, 0)
})

test('bad messages are refused; a flood is slowed down', () => {
  const c = fresh()
  assert.throws(() => c.post('Alex', { text: '   ' }), ChatError)
  assert.throws(() => c.post('Alex', { text: 'x'.repeat(501) }), ChatError)
  assert.throws(() => c.post('Alex', { to: 'alex', text: 'me' }), ChatError)
  assert.throws(() => c.post('Alex', { to: 'bad|name', text: 'x' }), ChatError)
  const t = 5_000_000
  for (let i = 0; i < 6; i++) c.post('Spam', { text: `m${i}` }, t + i)
  assert.throws(() => c.post('Spam', { text: 'one more' }, t + 10), (e: unknown) => e instanceof ChatError && e.status === 429)
  assert.doesNotThrow(() => c.post('Spam', { text: 'later' }, t + 11_000))
})

test('online: who polled in the last 30 seconds', () => {
  const c = fresh()
  c.touch('Alex', 0)
  c.touch('Bea', 20_000)
  assert.deepEqual(c.online(40_000), ['Bea'])
})

test('auto login: loopback and this machine\'s own addresses are one machine, others stay apart', async () => {
  const { normalAddress } = await import('../src/domain/localexile.ts')
  assert.equal(normalAddress('::ffff:127.0.0.1'), normalAddress('::1'))
  assert.equal(normalAddress('127.0.0.1'), 'this machine')
  assert.equal(normalAddress('::ffff:192.0.2.77'), '192.0.2.77')
  assert.notEqual(normalAddress('192.0.2.77'), normalAddress('192.0.2.78'))
})
