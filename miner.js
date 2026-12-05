// Mining brain: god-mode effects, mining, loot delivery, owner commands, optional Claude AI chat
const { pathfinder, Movements, goals } = require('mineflayer-pathfinder')
const { Vec3 } = require('vec3')

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// Preferred Y level for tunnelling when no ore is nearby
const PREF_Y = { diamond: -58, redstone: -58, gold: -16, iron: 16, coal: 45, copper: 48, lapis: 0, debris: 15, quartz: 10 }

// Words (English + Hinglish) -> resource key
const ALIASES = {
  diamond: ['diamond', 'hira', 'heera'], iron: ['iron', 'lohe', 'loha'], gold: ['gold', 'sona', 'sone'],
  coal: ['coal', 'koyla', 'koyle'], copper: ['copper', 'tamba', 'tambe'], redstone: ['redstone'],
  lapis: ['lapis'], emerald: ['emerald'], quartz: ['quartz'], debris: ['debris', 'netherite'],
  wood: ['wood', 'log', 'logs', 'lakdi', 'tree', 'ped'], stone: ['cobblestone', 'cobble', 'stone', 'patthar', 'pathar'],
  sand: ['sand', 'ret'], dirt: ['dirt', 'mitti'], gravel: ['gravel']
}

// Convert a resource word to block names that exist in this Minecraft version
function resolveBlocks(registry, word) {
  let w = String(word || '').toLowerCase().replace(/[^a-z_]/g, '')
  for (const [key, list] of Object.entries(ALIASES)) if (list.includes(w)) w = key
  const by = registry.blocksByName
  let names = []
  if (w === 'wood') names = Object.keys(by).filter((n) => n.endsWith('_log') || n.endsWith('_stem'))
  else if (w === 'stone') names = ['stone', 'cobblestone', 'deepslate', 'andesite', 'diorite', 'granite'].filter((n) => by[n])
  else if (w === 'quartz') names = ['nether_quartz_ore']
  else if (w === 'debris') names = ['ancient_debris']
  else names = [w, `${w}_ore`, `deepslate_${w}_ore`, `nether_${w}_ore`].filter((n) => by[n])
  names = names.filter((n) => by[n])
  return { key: w, names, ids: names.map((n) => by[n].id) }
}

function detectResource(text) {
  const t = ' ' + text.toLowerCase().replace(/[^a-z0-9_ ]/g, ' ') + ' '
  for (const list of Object.values(ALIASES)) for (const a of list) if (t.includes(' ' + a + ' ')) return a
  return null
}

// Simple (no AI needed) command parser: English + Hinglish
function regexParse(text) {
  const t = text.toLowerCase()
  const has = (re) => re.test(t)
  const num = (t.match(/\d+/) || [])[0]
  if (has(/\b(stop|ruk|ruko|band|cancel|bas)\b/)) return { action: 'stop' }
  if (has(/\b(status|kya kar|kaisa|kitna|progress)\b/)) return { action: 'status' }
  if (has(/\b(inv|inventory|bag|jhola)\b/)) return { action: 'inventory' }
  if (has(/\b(give|loot|de\s?do|de\s?de|dedo|saman|drop)\b/) && !has(/\bmine|khod/)) return { action: 'give' }
  if (has(/\b(come|aao|aajao|aa\s?ja|idhar|yaha|yahan)\b/)) return { action: 'come' }
  if (has(/\b(follow|peeche|saath)\b/)) return { action: 'follow' }
  const res = detectResource(text)
  if (has(/\b(mine|mining|dig|khod|khodo|nikal|nikalo|collect|laao|lao|la do|chahiye)\b/) || (res && num)) {
    return { action: 'mine', block: res || 'diamond', count: num ? parseInt(num, 10) : 16 }
  }
  return null
}

module.exports = function attachMiner(bot, cfg, log, state) {
  bot.loadPlugin(pathfinder)
  const OWNER = cfg.owner
  const isOwner = (name) => norm(name) === norm(OWNER)
  const say = (m) => { try { bot.chat(String(m).slice(0, 250)) } catch {} }

  let mv = null, runId = 0, task = null, isOp = null, godTimer = null, busy = false, eating = false
  const blacklist = new Set()
  const stats = { mined: 0, delivered: 0 }
  state.task = '-'; state.op = 'unknown'; state.mined = 0; state.ai = '-'

  const owner = () => Object.values(bot.players).find((p) => isOwner(p.username))
  const ownerEntity = () => { const p = owner(); return p && p.entity }

  // ---------- God mode (infinite health) ----------
  const EFFECTS = [
    'resistance infinite 4 true', 'regeneration infinite 4 true', 'saturation infinite 4 true',
    'fire_resistance infinite 0 true', 'water_breathing infinite 0 true', 'night_vision infinite 0 true'
  ]
  async function applyGod() {
    if (!cfg.godMode) return
    for (const e of EFFECTS) { say(`/effect give @s minecraft:${e}`); await sleep(350) }
  }

  bot.on('messagestr', (msg) => {
    if (/unknown or incomplete command|do not have permission|don't have permission|no permission/i.test(msg)) {
      if (isOp !== false) {
        isOp = false; state.op = 'NO (bot op nahi hai)'
        log(`[god] Bot OP nahi hai -> infinite health nahi lagega. Aternos Console me likho: op ${bot.username}`)
        say(`Mujhe OP do (console: op ${bot.username}) tab infinite health milega.`)
      }
    }
  })

  // ---------- Movement helpers ----------
  async function gotoSafe(goal, ms = 60000) {
    let to
    const timeout = new Promise((_, rej) => { to = setTimeout(() => { try { bot.pathfinder.stop() } catch {} rej(new Error('goto timeout')) }, ms) })
    try { await Promise.race([bot.pathfinder.goto(goal), timeout]) } finally { clearTimeout(to) }
  }

  const food = () => bot.inventory.items().filter((i) => bot.registry.foods[i.type])
  async function autoEat() {
    if (eating || bot.food === undefined || bot.food > 14 || isOp === true) return
    const f = food()[0]
    if (!f) return
    eating = true
    try { await bot.equip(f, 'hand'); await bot.consume() } catch {} finally { eating = false }
  }

  function unsafeBlock(pos) {
    if (isOp === true) return false // god mode: lava is harmless
    for (const d of [[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]]) {
      const b = bot.blockAt(pos.offset(d[0], d[1], d[2]))
      if (b && (b.name === 'lava' || b.name === 'water')) return true
    }
    return false
  }

  async function equipBest(block) {
    try {
      const tool = bot.pathfinder.bestHarvestTool(block)
      if (tool) await bot.equip(tool, 'hand')
    } catch {}
  }

  async function collectDrops() {
    await sleep(350)
    for (let i = 0; i < 6; i++) {
      const items = Object.values(bot.entities).filter((e) => (e.name === 'item' || e.objectType === 'Item') && e.position && e.position.distanceTo(bot.entity.position) < 8)
      if (!items.length) return
      items.sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position))
      try { await gotoSafe(new goals.GoalNear(items[0].position.x, items[0].position.y, items[0].position.z, 1), 8000) } catch { return }
    }
  }

  // ---------- Loot delivery ----------
  const KEEP = /(_pickaxe|_axe|_shovel|_hoe|_sword|_helmet|_chestplate|_leggings|_boots|shield|torch|^bread$|^cooked_|^golden_apple|^apple$|^carrot$|^baked_potato$|^steak$)/
  const lootItems = () => bot.inventory.items().filter((i) => !KEEP.test(i.name))

  async function deliver() {
    const items = lootItems()
    if (!items.length) { return false }
    let ent = ownerEntity()
    const p = owner()
    if (!ent) {
      if (!p) { say(`${OWNER} server me nahi hai, loot mere paas rakha hai.`); return false }
      if (isOp === true) { say(`/tp ${bot.username} ${p.username}`); await sleep(2500); ent = ownerEntity() }
      if (!ent) { say(`${OWNER} mere paas aao, loot dena hai!`); for (let i = 0; i < 30 && !ent; i++) { await sleep(2000); ent = ownerEntity() } }
      if (!ent) return false
    }
    try { await gotoSafe(new goals.GoalNear(ent.position.x, ent.position.y, ent.position.z, 2), 30000) } catch {}
    ent = ownerEntity() || ent
    try { await bot.lookAt(ent.position.offset(0, 1.5, 0)) } catch {}
    let n = 0
    for (const it of lootItems()) {
      try { await bot.toss(it.type, it.metadata, it.count); n += it.count; await sleep(200) } catch {}
    }
    stats.delivered += n
    say(`Ye lo ${OWNER}! ${n} items de diye.`)
    return n > 0
  }

  // ---------- Mining ----------
  async function exploreStep(prefY) {
    const p = bot.entity.position.floored()
    let ty = p.y
    if (prefY != null && Math.abs(p.y - prefY) > 2) ty = p.y + Math.sign(prefY - p.y) * Math.min(10, Math.abs(prefY - p.y))
    const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]]
    const d = ty !== p.y ? [0, 0] : dirs[Math.floor(Math.random() * 4)]
    await gotoSafe(new goals.GoalBlock(p.x + d[0] * 14, ty, p.z + d[1] * 14), 45000)
  }

  async function runMine(word, count) {
    const { key, names, ids } = resolveBlocks(bot.registry, word)
    if (!ids.length) { say(`"${word}" naam ka block mujhe nahi mila.`); return }
    const id = ++runId
    try { bot.pathfinder.stop() } catch {}
    task = { type: 'mine', what: key, target: count, mined: 0 }
    state.task = `mine ${key} 0/${count}`
    say(`Theek hai! ${count} ${key} mine kar raha hoon.`)
    let explore = 0, fails = 0
    while (id === runId && task.mined < count) {
      try {
        await autoEat()
        if (bot.inventory.emptySlotCount() <= 2) {
          if (cfg.autoDeliver) { await deliver(); if (bot.inventory.emptySlotCount() <= 2) { say('Inventory full hai, loot nahi de paya. Ruk raha hoon.'); break } }
          else { say('Inventory full! `loot` bolo.'); break }
        }
        const found = bot.findBlocks({ matching: ids, maxDistance: 64, count: 24 })
          .filter((v) => !blacklist.has(v.toString()) && !unsafeBlock(v))
        if (!found.length) {
          if (++explore > (cfg.maxExploreSteps || 12)) { say(`Aas paas ${key} nahi mila. Doosri jagah le chalo.`); break }
          try { await exploreStep(PREF_Y[key]) } catch { await sleep(1000) }
          continue
        }
        explore = 0
        const pos = found[0]
        const block = bot.blockAt(pos)
        if (!block || !ids.includes(block.type)) { blacklist.add(pos.toString()); continue }
        await gotoSafe(new goals.GoalGetToBlock(pos.x, pos.y, pos.z), 60000)
        if (id !== runId) break
        const fresh = bot.blockAt(pos)
        if (!fresh || !ids.includes(fresh.type)) continue
        await equipBest(fresh)
        await bot.dig(fresh)
        task.mined++; stats.mined++; fails = 0
        state.mined = stats.mined
        state.task = `mine ${key} ${task.mined}/${count}`
        await collectDrops()
      } catch (e) {
        fails++
        if (task) log(`[mine] problem: ${e.message}`)
        if (fails > 8) { say('Bahut errors aa rahe hain, ruk raha hoon.'); break }
        await sleep(800)
      }
    }
    if (id === runId) {
      const done = task ? task.mined : 0
      state.task = '-'; task = null
      say(`${key} mining khatam: ${done} blocks.`)
      if (cfg.autoDeliver && done > 0) await deliver()
    }
  }

  // ---------- Commands ----------
  function stopAll() {
    runId++; task = null; state.task = '-'
    try { bot.pathfinder.setGoal(null); bot.pathfinder.stop() } catch {}
  }

  async function execute(cmd) {
    if (busy && cmd.action !== 'stop') { /* new command replaces the old one */ }
    switch (cmd.action) {
      case 'stop': stopAll(); say('Ruk gaya.'); break
      case 'status': say(task ? `Mining: ${task.mined}/${task.target} ${task.what}` : `Free hoon. Total mined: ${stats.mined}, diya: ${stats.delivered}. OP: ${isOp === true ? 'haan' : isOp === false ? 'nahi' : '?'}`); break
      case 'inventory': {
        const top = bot.inventory.items().slice(0, 8).map((i) => `${i.name} x${i.count}`).join(', ')
        say(top || 'Inventory khali hai.'); break
      }
      case 'give': stopAll(); if (!(await deliver())) say('Dene ke liye kuch nahi (ya aap door ho).'); break
      case 'come': {
        stopAll(); const e = ownerEntity()
        if (e) { say('Aa raha hoon!'); try { await gotoSafe(new goals.GoalNear(e.position.x, e.position.y, e.position.z, 2), 40000) } catch {} }
        else if (isOp === true && owner()) { say(`/tp ${bot.username} ${owner().username}`) }
        else say('Aap mujhe dikh nahi rahe, paas aao.')
        break
      }
      case 'follow': {
        stopAll(); const e = ownerEntity()
        if (e) { bot.pathfinder.setGoal(new goals.GoalFollow(e, 2), true); say('Peeche aa raha hoon.') } else say('Aap mujhe dikh nahi rahe.')
        break
      }
      case 'mine': runMine(cmd.block || 'diamond', Math.max(1, Math.min(2000, cmd.count || 16))); break
      case 'chat': if (cmd.reply) say(cmd.reply); break
    }
  }

  // ---------- Optional AI for natural language (Gemini or Claude) ----------
  // Keys are read ONLY from environment variables (never put keys in config.json / GitHub)
  const GEMINI_KEY = process.env.GEMINI_API_KEY
  const CLAUDE_KEY = process.env.ANTHROPIC_API_KEY
  const GEMINI_MODEL = process.env.GEMINI_MODEL || (cfg.ai && cfg.ai.geminiModel) || 'gemini-flash-latest'
  const CLAUDE_MODEL = process.env.AI_MODEL || (cfg.ai && cfg.ai.model) || 'claude-haiku-5-5'
  const PROVIDER = GEMINI_KEY ? 'gemini' : CLAUDE_KEY ? 'claude' : null
  if (PROVIDER && cfg.ai && cfg.ai.enabled) { state.ai = `ON (${PROVIDER})`; log(`[ai] Smart mode ON using ${PROVIDER}`) } else state.ai = 'OFF (key nahi)'
  const SYSTEM = 'You are the brain of a Minecraft mining bot. The owner talks to you in English or Hinglish. Reply with ONLY one JSON object, no markdown: {"action":"mine|come|follow|stop|give|status|inventory|chat","block":"diamond|iron|gold|coal|copper|redstone|lapis|emerald|quartz|debris|wood|stone|sand|dirt|gravel|null","count":number or null,"reply":"short friendly reply under 120 chars in the same language as the owner"}. Use "mine" when asked to collect/mine something, "give" when asked to hand over loot/items, "chat" for normal conversation. Never invent other actions.'
  let lastAi = 0

  async function callModel(userText, signal) {
    if (PROVIDER === 'gemini') {
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`, {
        method: 'POST', signal,
        headers: { 'content-type': 'application/json', 'x-goog-api-key': GEMINI_KEY },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: SYSTEM }] },
          contents: [{ role: 'user', parts: [{ text: userText }] }],
          generationConfig: { responseMimeType: 'application/json', maxOutputTokens: 512, temperature: 0.3 }
        })
      })
      if (!res.ok) { log(`[ai] Gemini HTTP ${res.status} ${(await res.text()).slice(0, 160)}`); return null }
      const data = await res.json()
      const parts = (data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts) || []
      return parts.map((p) => p.text || '').join('')
    }
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST', signal,
      headers: { 'content-type': 'application/json', 'x-api-key': CLAUDE_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: CLAUDE_MODEL, max_tokens: 200, system: SYSTEM, messages: [{ role: 'user', content: userText }] })
    })
    if (!res.ok) { log(`[ai] Claude HTTP ${res.status}`); return null }
    const data = await res.json()
    return (data.content || []).map((c) => c.text || '').join('')
  }

  async function aiParse(text) {
    if (!PROVIDER || !(cfg.ai && cfg.ai.enabled)) return null
    if (Date.now() - lastAi < 2500) return null
    lastAi = Date.now()
    const ctrl = new AbortController(); const to = setTimeout(() => ctrl.abort(), 15000)
    try {
      const raw0 = await callModel(`Bot state: ${task ? `mining ${task.what} ${task.mined}/${task.target}` : 'idle'}, OP: ${isOp}. Owner says: ${text.slice(0, 300)}`, ctrl.signal)
      if (!raw0) return null
      const raw = raw0.replace(/```json|```/g, '').trim()
      const j = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1))
      const ok = ['mine', 'come', 'follow', 'stop', 'give', 'status', 'inventory', 'chat']
      if (!ok.includes(j.action)) return null
      return {
        action: j.action, block: j.block && j.block !== 'null' ? String(j.block).toLowerCase().replace(/[^a-z_]/g, '') : null,
        count: Number.isFinite(+j.count) ? +j.count : null, reply: j.reply ? String(j.reply).slice(0, 200) : null
      }
    } catch (e) { log(`[ai] error: ${e.message}`); return null } finally { clearTimeout(to) }
  }

  const seen = new Map()
  async function onMessage(username, message) {
    if (!username || username === bot.username || !isOwner(username)) return
    const k = username + message
    if (seen.has(k) && Date.now() - seen.get(k) < 1500) return
    seen.set(k, Date.now())
    const text = message.replace(/^[!\/.]/, '').trim()
    if (!text) return
    log(`[owner] ${username}: ${text}`)
    let cmd = regexParse(text)
    if (!cmd || cmd.action === 'mine' || cmd.action === 'chat') {
      const ai = await aiParse(text)
      if (ai) { if (ai.reply && ai.action !== 'chat') say(ai.reply); cmd = ai }
    }
    if (!cmd) { say('Samjha nahi. Bolo: "mine 20 diamond", "loot do", "aao", "ruko".'); return }
    if (cmd.action === 'mine' && (!cmd.block)) cmd.block = detectResource(text) || 'diamond'
    execute(cmd).catch((e) => log('[cmd] error:', e.message))
  }

  bot.on('chat', (u, m) => onMessage(u, m))
  bot.on('whisper', (u, m) => onMessage(u, m))
  bot.on('messagestr', (msg) => { const m = msg.match(/^<([^>]+)>\s*(.+)$/); if (m) onMessage(m[1].replace(/§./g, ''), m[2]) })

  bot.once('spawn', () => {
    mv = new Movements(bot)
    mv.canDig = true; mv.allowSprinting = true; mv.maxDropDown = 3
    bot.pathfinder.setMovements(mv)
    setTimeout(applyGod, 2500)
    godTimer = setInterval(() => { if (isOp !== false) applyGod() }, 5 * 60000)
    if (cfg.godMode && isOp === null) setTimeout(() => { if (isOp === null) { isOp = true; state.op = 'YES (effects laga diye)' } }, 6000)
    say(`Namaste ${OWNER}! Main taiyaar hoon. Bolo: "mine 20 diamond", "loot do", "aao".`)
  })
  bot.on('respawn', () => setTimeout(applyGod, 2000))
  bot.on('health', () => { if (bot.health < 8 && isOp !== true) autoEat() })
  bot.on('food', autoEat)
  bot.once('end', () => { clearInterval(godTimer); runId++ })

  return { stopAll, regexParse, resolveBlocks, norm }
}
module.exports.helpers = { regexParse, resolveBlocks, detectResource, norm }
