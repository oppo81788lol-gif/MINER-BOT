const mineflayer = require('mineflayer')
const attachMiner = require('./miner')
const mk = (name) => mineflayer.createBot({ host: '127.0.0.1', port: 25577, username: name, auth: 'offline', version: '1.21.4' })
const owner = mk('NARUTO_BOY8757')
const bot = mk('MinerBot')
const state = {}
const cfg = { owner: 'NARUTO BOY8757', godMode: false, autoDeliver: true, maxExploreSteps: 3, ai: { enabled: false } }
const api = attachMiner(bot, cfg, (...a) => console.log('[log]', ...a), state)
bot.on('chat', (u, m) => console.log('[chat]', u + ':', m))
bot.on('messagestr', (m) => { if (!/<|joined/.test(m)) console.log('[sys]', m) })
for (const b of [owner, bot]) { b.on('error', (e) => console.log('error', e.message)); b.on('kicked', (r) => console.log('kicked', JSON.stringify(r).slice(0, 150))) }
const cnt = (b, n) => b.inventory.items().filter(i => i.name === n).reduce((a, i) => a + i.count, 0)
let ready = 0
const go = async () => {
  await new Promise(r => setTimeout(r, 3500))
  console.log('bot inv:', bot.inventory.items().map(i => i.name + 'x' + i.count).join(', '))
  console.log('bot at', bot.entity.position.floored().toString(), '| owner at', owner.entity.position.floored().toString())
  // owner walks away ~25 blocks so delivery must travel
  owner.setControlState('forward', true); owner.setControlState('sprint', true)
  await new Promise(r => setTimeout(r, 4000)); owner.setControlState('forward', false)
  console.log('owner now at', owner.entity.position.floored().toString())
  const job = { cancelled: false, chk() { if (this.cancelled) throw new Error('cancelled') } }
  console.log('--- mining 6 cobblestone ---')
  const t0 = Date.now()
  try {
    const n = await api.mineGeneric(job, 'cobblestone', 6, { noDeliver: true })
    console.log('mined items:', n, 'in', Math.round((Date.now() - t0) / 1000) + 's', '| cobble in inv:', cnt(bot, 'cobblestone'))
  } catch (e) { console.log('MINE FAILED:', e.stack.split('\n').slice(0, 3).join(' | ')) }
  console.log('toss plan:', JSON.stringify(api.tossPlan().map(p => p.name + 'x' + p.count)))
  console.log('--- delivering ---')
  const before = { diamond: cnt(owner, 'diamond'), dirt: cnt(owner, 'dirt'), cobble: cnt(owner, 'cobblestone') }
  try { await api.deliver(job) } catch (e) { console.log('DELIVER FAILED:', e.stack.split('\n').slice(0, 3).join(' | ')) }
  await new Promise(r => setTimeout(r, 4000))
  console.log('dist bot-owner:', bot.entity.position.distanceTo(owner.entity.position).toFixed(1))
  console.log('owner got -> diamond', cnt(owner, 'diamond') - before.diamond, 'dirt', cnt(owner, 'dirt') - before.dirt, 'cobble', cnt(owner, 'cobblestone') - before.cobble)
  console.log('bot kept  -> cobble', cnt(bot, 'cobblestone'), 'pickaxe', cnt(bot, 'wooden_pickaxe'))
  process.exit(0)
}
let spawned = 0
for (const b of [owner, bot]) b.once('spawn', () => { if (++spawned === 2) go() })
setTimeout(() => { console.log('GLOBAL TIMEOUT'); process.exit(1) }, 110000)
