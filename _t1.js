const mineflayer = require('mineflayer')
const attachMiner = require('./miner')
const bot = mineflayer.createBot({ host: '127.0.0.1', port: 25577, username: 'MinerBot', auth: 'offline', version: '1.21.4' })
const state = {}
const cfg = { owner: 'NARUTO BOY8757', godMode: false, autoDeliver: false, maxExploreSteps: 3, ai: { enabled: false } }
attachMiner(bot, cfg, (...a) => console.log('[log]', ...a), state)
bot.on('error', (e) => console.log('bot error', e.message))
bot.on('kicked', (r) => console.log('kicked', JSON.stringify(r).slice(0, 200)))
bot.once('spawn', async () => {
  console.log('spawned at', bot.entity.position.toString(), 'gm', bot.game.gameMode)
  await new Promise(r => setTimeout(r, 3000))
  const below = bot.blockAt(bot.entity.position.offset(0, -1, 0))
  console.log('standing on', below && below.name)
  const stone = bot.findBlocks({ matching: [bot.registry.blocksByName.stone.id], maxDistance: 32, count: 200 }).length
  const logIds = bot.registry.blocksArray.filter(b => b.name.endsWith('_log')).map(b => b.id)
  console.log('stone nearby:', stone, '| logs nearby:', bot.findBlocks({ matching: logIds, maxDistance: 64, count: 50 }).length)
  process.exit(0)
})
setTimeout(() => { console.log('timeout'); process.exit(1) }, 25000)
