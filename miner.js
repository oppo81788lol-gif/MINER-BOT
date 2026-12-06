// Smart miner brain: god-mode, mining with tool tiers, auto crafting/smelting, loot delivery,
// stuck rescue, multi-step plans and optional AI (Gemini / Claude) that understands any language.
const { pathfinder, Movements, goals } = require('mineflayer-pathfinder')
const { Vec3 } = require('vec3')

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ---------------- Static knowledge ----------------
const PREF_Y = { diamond: -58, redstone: -58, gold: -16, iron: 16, coal: 45, copper: 48, lapis: 0, debris: 15, quartz: 10 }
const ALIASES = {
  diamond: ['diamond', 'hira', 'heera'], iron: ['iron', 'lohe', 'loha'], gold: ['gold', 'sona', 'sone'],
  coal: ['coal', 'koyla', 'koyle'], copper: ['copper', 'tamba', 'tambe'], redstone: ['redstone'],
  lapis: ['lapis'], emerald: ['emerald'], quartz: ['quartz'], debris: ['debris', 'netherite'],
  wood: ['wood', 'log', 'logs', 'lakdi', 'tree', 'ped'], stone: ['cobblestone', 'cobble', 'stone', 'patthar', 'pathar'],
  sand: ['sand', 'ret'], dirt: ['dirt', 'mitti'], gravel: ['gravel']
}
const TIER_RANK = { wooden: 1, golden: 1, copper: 2, stone: 2, iron: 3, diamond: 4, netherite: 5 }
const TIER_NAMES = [null, 'wooden', 'stone', 'iron', 'diamond']
const rankOfTool = (name) => { const m = /^([a-z]+)_pickaxe$/.exec(name || ''); return m ? (TIER_RANK[m[1]] || 0) : 0 }

function resolveBlocks(registry, word) {
  let w = String(word || '').toLowerCase().replace(/[^a-z_]/g, '')
  for (const [key, list] of Object.entries(ALIASES)) if (list.includes(w)) w = key
  const by = registry.blocksByName
  let names = []
  if (w === 'wood') names = Object.keys(by).filter((n) => n.endsWith('_log') || n.endsWith('_stem'))
  else if (w === 'stone') names = ['stone', 'cobblestone', 'deepslate', 'andesite', 'diorite', 'granite']
  else if (w === 'cobble') names = ['stone', 'cobblestone', 'deepslate']
  else if (w === 'quartz') names = ['nether_quartz_ore']
  else if (w === 'debris') names = ['ancient_debris']
  else names = [w, `${w}_ore`, `deepslate_${w}_ore`, `nether_${w}_ore`]
  names = names.filter((n) => by[n])
  return { key: w, names, ids: names.map((n) => by[n].id) }
}

// minimum pickaxe rank needed to get drops from this block
function neededRank(block, registry) {
  if (!block || !block.harvestTools) return 0
  let min = 99
  for (const id of Object.keys(block.harvestTools)) {
    const it = registry.items[id]
    const r = it ? rankOfTool(it.name) : 0
    if (r && r < min) min = r
  }
  return min === 99 ? 0 : min
}

function detectResource(text) {
  const t = ' ' + text.toLowerCase().replace(/[^a-z0-9_ ]/g, ' ') + ' '
  for (const list of Object.values(ALIASES)) for (const a of list) if (t.includes(' ' + a + ' ')) return a
  return null
}

function detectTier(text) {
  const t = text.toLowerCase()
  if (/diamond|hira|heera/.test(t)) return 'diamond'
  if (/iron|lohe|loha/.test(t)) return 'iron'
  if (/stone|patthar/.test(t)) return 'stone'
  if (/wood|lakdi/.test(t)) return 'wooden'
  return 'iron'
}

// Fallback parser when AI is OFF / failed (English + Hinglish, tolerant to typos)
function regexParse(text) {
  const t0 = text.toLowerCase()
  const t = t0.replace(/(.)\1+/g, '$1') // "bnaoo" -> "bnao"
  const has = (re) => re.test(t0) || re.test(t)
  const num = (t.match(/\d+/) || [])[0]
  if (has(/\b(stop|ruk|ruko|band|cancel|bas)\b/)) return { action: 'stop' }
  if (has(/\b(status|kya kar|progress)\b/)) return { action: 'status' }
  if (has(/\b(inv|inventory|bag|jhola)\b/)) return { action: 'inventory' }
  const wantTool = has(/(pick|pickax|pickeax|axe|tool)/) && has(/(bna|ban|make|craft|upgrade|bnao|banao)/)
  const res = detectResource(text)
  const wantMine = res && (has(/\b(mine|mining|min|dig|khod|khodo|nikal|nikalo|collect|lao|la do|chahiye)\b/) || num)
  if (wantTool && wantMine) return { action: 'plan', steps: [{ action: 'upgrade', tier: detectTier(text) }, { action: 'mine', block: res, count: num ? parseInt(num, 10) : 16 }] }
  if (wantTool) return { action: 'upgrade', tier: detectTier(text) }
  if (has(/\b(give|loot|de\s?do|de\s?de|dedo|saman|drop)\b/) && !has(/\bmine|khod/)) return { action: 'give' }
  if (has(/\b(come|aao|ao|aajao|ajao|aa\s?ja|idhar|yaha|yahan|tp|teleport|mere pa+s+)\b/) || has(/mere pa+s+ (aa|ao)/)) return { action: 'come' }
  if (has(/\b(follow|peeche|saath)\b/)) return { action: 'follow' }
  if (wantMine) return { action: 'mine', block: res, count: num ? parseInt(num, 10) : 16 }
  if (has(/\b(mine|mining|karo|continue|aage|jaari|resume)\b/)) return { action: 'continue' }
  return null
}

module.exports = function attachMiner(bot, cfg, log, state) {
  bot.loadPlugin(pathfinder)
  const OWNER = cfg.owner
  const isOwner = (name) => norm(name) === norm(OWNER)

  // ---- chat throttle so the server does not kick for spam ----
  const sayQ = []; let sayBusy = false
  async function drain() { sayBusy = true; while (sayQ.length) { try { bot.chat(sayQ.shift()) } catch {} await sleep(900) } sayBusy = false }
  let lastCmdAt = 0, lastErrSay = 0
  const say = (m) => { if (String(m).startsWith('/')) lastCmdAt = Date.now(); sayQ.push(String(m).slice(0, 250)); if (!sayBusy) drain() }

  let mvDig = null, mvWalk = null, runId = 0, planToken = 0, task = null, isOp = null, godTimer = null, watchTimer = null
  let eating = false, activity = null, lastPos = null, lastProgress = Date.now(), unstucking = false, depth = 0
  let lastMine = null
  const blacklist = new Set()
  const stats = { mined: 0, delivered: 0 }
  Object.assign(state, { task: '-', op: 'unknown', mined: 0, ai: '-' })
  const alive = (id) => id === runId
  const progress = () => { lastProgress = Date.now() }

  const owner = () => Object.values(bot.players).find((p) => isOwner(p.username))
  const ownerEntity = () => { const p = owner(); return p && p.entity }

  // ---- inventory helpers ----
  const items = () => bot.inventory.items()
  const countItems = (re) => items().filter((i) => re.test(i.name)).reduce((a, i) => a + i.count, 0)
  const bestRank = () => items().reduce((m, i) => Math.max(m, rankOfTool(i.name)), 0)
  const bestPickName = () => { let b = null, r = 0; for (const i of items()) { const k = rankOfTool(i.name); if (k > r) { r = k; b = i.name } } return b || 'none' }

  // ---------------- God mode ----------------
  const EFFECTS = ['resistance infinite 4 true', 'regeneration infinite 4 true', 'saturation infinite 4 true',
    'fire_resistance infinite 0 true', 'water_breathing infinite 0 true', 'night_vision infinite 0 true']
  async function applyGod() {
    if (!cfg.godMode) return
    for (const e of EFFECTS) say(`/effect give @s minecraft:${e}`)
  }
  const canOp = () => isOp !== false
  bot.on('messagestr', (msg) => {
    const recent = Date.now() - lastCmdAt < 4000
    if (recent && /unknown|incomplete|permission|no entity|not found|invalid|expected|cannot/i.test(msg)) {
      log(`[server-msg] ${msg}`)
      if (Date.now() - lastErrSay > 3000) { lastErrSay = Date.now(); say(`Server ne command mana kiya: ${msg.slice(0, 110)}`) }
    }
    if (recent && /unknown or incomplete command|do not have permission|don't have permission|no permission/i.test(msg)) {
      if (isOp !== false) {
        isOp = false; state.op = 'NO (bot op nahi hai)'
        log(`[god] Bot OP nahi hai. Aternos Console me likho: op ${bot.username}`)
        say(`Mujhe OP do (console: op ${bot.username}) tab infinite health aur teleport milega.`)
      }
    }
  })

  // ---------------- Movement ----------------
  function useMoves(kind) {
    try { bot.pathfinder.setMovements(kind === 'walk' ? mvWalk : mvDig) } catch {}
  }
  async function gotoSafe(goal, ms = 60000, kind = 'dig') {
    useMoves(kind)
    let to
    const timeout = new Promise((_, rej) => { to = setTimeout(() => { try { bot.pathfinder.stop() } catch {} rej(new Error('goto timeout')) }, ms) })
    try { await Promise.race([bot.pathfinder.goto(goal), timeout]); progress() } finally { clearTimeout(to) }
  }

  const foodItems = () => items().filter((i) => bot.registry.foods[i.type])
  async function autoEat() {
    if (eating || bot.food === undefined || bot.food > 14 || isOp === true) return
    const f = foodItems()[0]; if (!f) return
    eating = true
    try { await bot.equip(f, 'hand'); await bot.consume() } catch {} finally { eating = false }
  }

  function unsafeBlock(pos) {
    if (isOp === true) return false
    for (const d of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
      const b = bot.blockAt(pos.offset(d[0], d[1], d[2]))
      if (b && (b.name === 'lava' || b.name === 'water')) return true
    }
    return false
  }

  // choose best tool that can really harvest this block
  async function equipFor(block) {
    const cands = items().filter((i) => !block.harvestTools || block.canHarvest(i.type))
    if (block.harvestTools && !cands.length) return false
    let best = null, bt = Infinity
    for (const i of cands) {
      let t = 1e9
      try { t = block.digTime(i.type, false, false, false) } catch {}
      if (t < bt) { bt = t; best = i }
    }
    if (best) { try { await bot.equip(best, 'hand') } catch {} }
    return true
  }

  async function collectDrops() {
    await sleep(350)
    for (let i = 0; i < 6; i++) {
      const drops = Object.values(bot.entities).filter((e) => (e.name === 'item' || e.objectType === 'Item') && e.position && e.position.distanceTo(bot.entity.position) < 8)
      if (!drops.length) return
      drops.sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position))
      try { await gotoSafe(new goals.GoalNear(drops[0].position.x, drops[0].position.y, drops[0].position.z, 1), 8000, 'walk') } catch { return }
    }
  }

  // ---------------- Loot delivery ----------------
  const KEEP = /(_pickaxe$|_axe$|_shovel$|_hoe$|_sword$|_helmet$|_chestplate$|_leggings$|_boots$|^shield$|^torch$|^crafting_table$|^furnace$|^stick$|^bread$|^cooked_|^golden_apple$|^apple$|^carrot$|^baked_potato$|^steak$)/
  const SCAFFOLD = /^(cobblestone|dirt|cobbled_deepslate|netherrack)$/
  function tossList() {
    const out = []; let scaffoldKeep = 32
    for (const it of items()) {
      if (KEEP.test(it.name)) continue
      if (SCAFFOLD.test(it.name)) {
        const k = Math.min(scaffoldKeep, it.count); scaffoldKeep -= k
        if (it.count - k > 0) out.push({ item: it, count: it.count - k })
        continue
      }
      out.push({ item: it, count: it.count })
    }
    return out
  }

  // teleport the bot to the owner (needs OP). Tries several name spellings and verifies the result.
  async function tpToOwner() {
    const p = owner(); if (!p || !canOp()) return false
    const names = [...new Set([p.username, p.username.replace(/^[.*]/, ''), String(OWNER).replace(/\s+/g, '_')])]
    for (const n of names) {
      say(`/tp @s ${n}`)
      await sleep(2800)
      const e = ownerEntity()
      if (e && bot.entity.position.distanceTo(e.position) < 12) { progress(); return true }
      if (isOp === false) return false
    }
    return false
  }
  async function opGive(item) {
    if (!canOp()) return false
    say(`/give @s minecraft:${item}`)
    await sleep(1800)
    return items().some((i) => i.name === item)
  }

  async function deliver() {
    const list = tossList()
    if (!list.length) return false
    const p = owner()
    if (!p) { say(`${OWNER} server me nahi hai, loot mere paas rakha hai.`); return false }
    let ent = p.entity
    const far = () => !ent || bot.entity.position.distanceTo(ent.position) > 6
    if (far() && canOp()) { await tpToOwner(); ent = (owner() || {}).entity }
    if (far() && !ent) {
      say(`${OWNER}, mere paas aao, loot dena hai! (ya mujhe OP do: op ${bot.username})`)
      for (let i = 0; i < 20 && !ent; i++) { await sleep(2000); ent = (owner() || {}).entity }
    }
    if (!ent) { say('Aap bahut door ho, loot nahi de paya. Paas aake "loot do" bolo.'); return false }
    try { await gotoSafe(new goals.GoalNear(ent.position.x, ent.position.y, ent.position.z, 2), 30000, 'walk') } catch {}
    ent = (owner() || {}).entity || ent
    if (bot.entity.position.distanceTo(ent.position) > 5) { say('Aap tak pahunch nahi paya, loot nahi diya. Paas aake "loot do" bolo.'); return false }
    try { await bot.lookAt(ent.position.offset(0, 1.5, 0)) } catch {}
    let n = 0
    for (const { item, count } of tossList()) {
      try { await bot.toss(item.type, item.metadata, count); n += count; await sleep(250) } catch {}
    }
    stats.delivered += n; progress()
    say(`Ye lo ${OWNER}! ${n} items de diye.`)
    return n > 0
  }

  // ---------------- Placing / crafting / smelting ----------------
  const AIR = new Set(['air', 'cave_air', 'void_air'])
  const FACES = [new Vec3(0, 1, 0), new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)]
  function findPlaceSpot() {
    const me = bot.entity.position.floored(); const best = []
    for (let dx = -2; dx <= 2; dx++) for (let dy = -2; dy <= 1; dy++) for (let dz = -2; dz <= 2; dz++) {
      const B = bot.blockAt(me.offset(dx, dy, dz))
      if (!B || B.boundingBox !== 'block') continue
      for (const f of FACES) {
        const P = B.position.plus(f)
        if (P.equals(me) || P.equals(me.offset(0, 1, 0))) continue
        const A = bot.blockAt(P)
        if (A && AIR.has(A.name)) best.push({ B, f, d: B.position.distanceTo(bot.entity.position) + (f.y === 1 ? 0 : 0.5) })
      }
    }
    best.sort((a, b) => a.d - b.d)
    return best[0] || null
  }
  async function placeItem(name) {
    const it = items().find((i) => i.name === name); if (!it) return false
    try { await bot.equip(it, 'hand') } catch { return false }
    const spot = findPlaceSpot(); if (!spot) { log('[place] jagah nahi mili'); return false }
    const target = spot.B.position.plus(spot.f)
    try { await bot.placeBlock(spot.B, spot.f) } catch (e) { log('[place] ' + e.message) }
    await sleep(500)
    const b = bot.blockAt(target)
    return !!(b && b.name === name)
  }
  async function craftByName(name, times, table) {
    const it = bot.registry.itemsByName[name]; if (!it) return false
    const rs = bot.recipesFor(it.id, null, 1, table || null)
    if (!rs.length) return false
    await bot.craft(rs[0], times, table || undefined); progress()
    return true
  }
  function ensurePlanks(n) {
    const have = countItems(/_planks$/)
    if (have >= n) return Promise.resolve(true)
    const log = items().find((i) => /_log$/.test(i.name))
    if (!log) return Promise.resolve(false)
    return craftByName(log.name.replace('_log', '_planks'), Math.ceil((n - have) / 4))
  }
  async function ensureSticks(n) {
    if (countItems(/^stick$/) >= n) return true
    if (!(await ensurePlanks(Math.max(2, countItems(/_planks$/))))) return false
    return craftByName('stick', 1)
  }
  async function ensureTable(id) {
    const tid = bot.registry.blocksByName.crafting_table.id
    let tb = bot.findBlock({ matching: tid, maxDistance: 20 })
    if (tb) { try { await gotoSafe(new goals.GoalNear(tb.position.x, tb.position.y, tb.position.z, 2), 20000, 'walk') } catch {} return tb }
    if (!countItems(/^crafting_table$/)) {
      if (countItems(/_planks$/) + 4 * countItems(/_log$/) < 4) await gather('wood', /_log$/, 1, id)
      await ensurePlanks(4)
      if (!(await craftByName('crafting_table', 1))) return null
    }
    if (!(await placeItem('crafting_table'))) return null
    return bot.findBlock({ matching: tid, maxDistance: 6 })
  }
  async function ensureFurnace(id) {
    const fid = bot.registry.blocksByName.furnace.id
    let fb = bot.findBlock({ matching: fid, maxDistance: 20 })
    if (fb) { try { await gotoSafe(new goals.GoalNear(fb.position.x, fb.position.y, fb.position.z, 2), 20000, 'walk') } catch {} return fb }
    if (!countItems(/^furnace$/)) {
      if (countItems(/^(cobblestone|cobbled_deepslate|blackstone)$/) < 8) await gather('cobble', /^(cobblestone|cobbled_deepslate|blackstone)$/, 8, id)
      const t = await ensureTable(id); if (!t) return null
      if (!(await craftByName('furnace', 1, t))) return null
    }
    if (!(await placeItem('furnace'))) return null
    return bot.findBlock({ matching: fid, maxDistance: 6 })
  }
  async function smelt(inputName, count, id) {
    const fb = await ensureFurnace(id); if (!fb) throw new Error('furnace nahi bana')
    if (countItems(/^(coal|charcoal)$/) < 1 && countItems(/_(log|planks)$/) < 3) await gather('coal', /^coal$/, 1, id)
    const fuel = items().find((i) => /^(coal|charcoal)$/.test(i.name)) || items().find((i) => /_(log|planks)$/.test(i.name))
    const input = items().find((i) => i.name === inputName)
    if (!fuel || !input) throw new Error('fuel ya input nahi hai')
    const f = await bot.openFurnace(fb)
    try {
      await f.putFuel(fuel.type, null, /coal|charcoal/.test(fuel.name) ? Math.max(1, Math.ceil(count / 8)) : Math.min(fuel.count, Math.ceil(count / 1.5) + 1))
      await f.putInput(input.type, null, Math.min(count, input.count))
      const until = Date.now() + (count * 10 + 20) * 1000
      while (Date.now() < until && alive(id)) { await sleep(2000); const o = f.outputItem(); if (o && o.count >= count) break }
      await f.takeOutput(); progress()
    } finally { try { f.close() } catch {} }
  }

  // ---------------- Core mining loop ----------------
  async function handleFull(id) {
    if (bot.inventory.emptySlotCount() > 2) return true
    if (cfg.autoDeliver && (await deliver()) && bot.inventory.emptySlotCount() > 2) return true
    say('Inventory full hai. Loot nahi de paya, ruk raha hoon.')
    return false
  }

  async function ensureToolFor(block, id) {
    const need = neededRank(block, bot.registry)
    if (need <= bestRank()) return true
    if (need > 4) throw new Error(`${block.name} ke liye netherite pickaxe chahiye (craft nahi hota)`)
    if (depth > 0) throw new Error('tool upgrade loop')
    say(`${block.name} ke liye ${TIER_NAMES[need]} pickaxe chahiye, pehle wo bana leta hoon.`)
    return ensureTier(need, id)
  }

  // mine blocks until done() is true. returns true when done
  async function mineCore({ word, done, id, onDig }) {
    const { key, ids } = resolveBlocks(bot.registry, word)
    if (!ids.length) throw new Error(`"${word}" block nahi mila`)
    let explore = 0, fails = 0, heading = Math.floor(Math.random() * 4)
    while (alive(id) && !done()) {
      try {
        await autoEat()
        if (!(await handleFull(id))) return false
        const found = bot.findBlocks({ matching: ids, maxDistance: 64, count: 24 })
          .filter((v) => !blacklist.has(v.toString()) && !unsafeBlock(v))
        if (!found.length) {
          if (++explore > (cfg.maxExploreSteps || 16)) { say(`Paas me ${key} nahi mila (${explore * 30} blocks tak dhoondha). Aap mujhe kisi aisi jagah le jao jahan ${key} ho.`); return false }
          const p = bot.entity.position.floored(); const py = PREF_Y[key]
          const D = [[1, 0], [0, 1], [-1, 0], [0, -1]]
          if (py == null) {
            // surface resource (wood, sand...): walk on top, no digging, keep one heading
            const d = D[heading % 4]
            try { await gotoSafe(new goals.GoalXZ(p.x + d[0] * 30, p.z + d[1] * 30), 45000, 'walk') }
            catch { heading++; try { await gotoSafe(new goals.GoalXZ(p.x + D[heading % 4][0] * 30, p.z + D[heading % 4][1] * 30), 30000, 'walk') } catch { await sleep(800) } }
          } else {
            // underground ore: go to a good Y level, then tunnel
            let ty = p.y
            if (Math.abs(p.y - py) > 2) ty = p.y + Math.sign(py - p.y) * Math.min(10, Math.abs(py - p.y))
            const d = ty !== p.y ? [0, 0] : D[heading % 4]
            try { await gotoSafe(new goals.GoalBlock(p.x + d[0] * 14, ty, p.z + d[1] * 14), 45000) } catch { heading++; await sleep(500) }
          }
          continue
        }
        explore = 0
        if (key === 'wood') { const by = bot.entity.position.y; found.sort((a, b2) => (a.distanceTo(bot.entity.position) + 3 * Math.max(0, a.y - by - 2)) - (b2.distanceTo(bot.entity.position) + 3 * Math.max(0, b2.y - by - 2))) }
        const pos = found[0]
        let block = bot.blockAt(pos)
        if (!block || !ids.includes(block.type)) { blacklist.add(pos.toString()); continue }
        if (!(await ensureToolFor(block, id))) return false
        if (!alive(id)) return false
        await gotoSafe(new goals.GoalGetToBlock(pos.x, pos.y, pos.z), 60000, key === 'wood' ? 'walk' : 'dig')
        if (!alive(id)) return false
        block = bot.blockAt(pos)
        if (!block || !ids.includes(block.type)) continue
        if (!(await equipFor(block))) { blacklist.add(pos.toString()); continue }
        await bot.dig(block)
        stats.mined++; state.mined = stats.mined; fails = 0; progress()
        if (onDig) onDig()
        await collectDrops()
      } catch (e) {
        fails++
        log(`[mine] ${e.message}`)
        if (e.message.includes('netherite') || e.message.includes('upgrade')) { say(e.message); return false }
        if (fails % 3 === 0) { try { await unstuck('errors') } catch {} }
        if (fails > 15) { say(`Bahut errors aa rahe hain (${e.message}). Ruk raha hoon.`); return false }
        await sleep(800)
      }
    }
    return done()
  }

  async function gather(word, re, target, id) {
    return mineCore({ word, id, done: () => countItems(re) >= target })
  }

  // ---------------- Tool upgrade pipeline ----------------
  async function ensureTier(rank, id) {
    if (rank > 4) throw new Error('netherite pickaxe craft nahi hota')
    depth++
    try {
      while (alive(id) && bestRank() < rank) {
        const next = Math.max(1, bestRank() >= 1 ? (bestRank() >= 2 ? (bestRank() >= 3 ? 4 : 3) : 2) : 1)
        say(`${TIER_NAMES[next]} pickaxe bana raha hoon...`)
        let ok = await craftPickaxe(next, id)
        if (!ok && cfg.allowGive !== false && canOp() && alive(id)) {
          say(`Crafting nahi hui, OP se ${TIER_NAMES[next]} pickaxe le raha hoon.`)
          ok = await opGive(`${TIER_NAMES[next]}_pickaxe`)
        }
        if (!ok) { say(`${TIER_NAMES[next]} pickaxe nahi ban paya.`); return false }
        say(`${TIER_NAMES[next]} pickaxe ready!`)
      }
      return bestRank() >= rank
    } finally { depth-- }
  }

  async function craftPickaxe(rank, id) {
    const name = `${TIER_NAMES[rank]}_pickaxe`
    if (rank === 1) {
      const planksAvail = () => countItems(/_planks$/) + 4 * countItems(/_log$/)
      const needTable = bot.findBlock({ matching: bot.registry.blocksByName.crafting_table.id, maxDistance: 20 }) || countItems(/^crafting_table$/) ? 0 : 4
      const need = 5 + needTable
      while (alive(id) && planksAvail() < need) { if (!(await gather('wood', /_log$/, countItems(/_log$/) + 1, id))) return fail('ped/lakdi nahi mili') }
      await ensurePlanks(need); await ensureSticks(2)
    } else if (rank === 2) {
      if (!(await gather('cobble', /^(cobblestone|cobbled_deepslate|blackstone)$/, 3, id))) return false
      if (countItems(/^stick$/) < 2) { if (countItems(/_(log|planks)$/) < 2 && !(await gather('wood', /_log$/, 1, id))) return false; await ensurePlanks(2); await ensureSticks(2) }
    } else if (rank === 3) {
      if (countItems(/^iron_ingot$/) < 3) {
        if (countItems(/^raw_iron$/) < 3 && !(await gather('iron', /^raw_iron$/, 3, id))) return false
        await smelt('raw_iron', 3, id)
      }
      if (countItems(/^stick$/) < 2) { if (countItems(/_(log|planks)$/) < 2 && !(await gather('wood', /_log$/, 1, id))) return false; await ensurePlanks(2); await ensureSticks(2) }
    } else if (rank === 4) {
      if (countItems(/^diamond$/) < 3 && !(await gather('diamond', /^diamond$/, 3, id))) return false
      if (countItems(/^stick$/) < 2) { if (countItems(/_(log|planks)$/) < 2 && !(await gather('wood', /_log$/, 1, id))) return false; await ensurePlanks(2); await ensureSticks(2) }
    }
    const table = await ensureTable(id); if (!table) return fail('crafting table nahi bana/rakh paya')
    const made = await craftByName(name, 1, table)
    return made || fail(`${name} ki recipe nahi chali (material/table dikkat)`)
  }
  function fail(msg) { log('[craft] ' + msg); say('Dikkat: ' + msg); return false }

  // ---------------- Activities ----------------
  async function withActivity(name, id, fn) {
    activity = name; state.activity = name; progress(); lastPos = bot.entity && bot.entity.position.clone()
    try { return await fn() } finally { if (alive(id)) { activity = null; state.activity = null } }
  }

  async function runMine(word, count, silent) {
    const { key, ids } = resolveBlocks(bot.registry, word)
    if (!ids.length) { say(`"${word}" naam ka block mujhe nahi mila.`); return }
    const id = ++runId
    try { bot.pathfinder.stop() } catch {}
    task = { type: 'mine', what: key, target: count, mined: 0 }
    lastMine = task
    state.task = `mine ${key} 0/${count}`
    if (!silent) say(`Theek hai! ${count} ${key} mine kar raha hoon.`)
    await withActivity('mine', id, async () => {
      await mineCore({ word: key, id, done: () => task && task.mined >= count, onDig: () => { if (task) { task.mined++; state.task = `mine ${key} ${task.mined}/${count}` } } })
    })
    if (alive(id)) {
      const done = task ? task.mined : 0
      state.task = '-'
      say(`${key} mining khatam: ${done} blocks.`)
      if (cfg.autoDeliver && done > 0) await withActivity('deliver', id, deliver)
      if (task && task.mined >= count) lastMine = null
      task = null
    }
  }

  async function runUpgrade(tierName, silent) {
    const rank = Math.max(1, TIER_NAMES.indexOf(tierName))
    const id = ++runId
    task = { type: 'upgrade', what: `${tierName} pickaxe`, target: 1, mined: 0 }
    state.task = `upgrade -> ${tierName} pickaxe`
    if (bestRank() >= rank) { say(`Mere paas pehle se ${bestPickName()} hai.`); task = null; state.task = '-'; return }
    await withActivity('upgrade', id, async () => {
      try { await ensureTier(rank, id) } catch (e) { say(`Upgrade nahi hua: ${e.message}`) }
    })
    if (alive(id)) {
      task = null; state.task = '-'
      if (bestRank() >= rank) say(`Ab mere paas ${bestPickName()} hai.`)
      else say(`Upgrade poora nahi hua. Abhi pickaxe: ${bestPickName()}. Upar "Dikkat:" wale message me wajah hai.`)
    }
  }

  async function craftItem(name) {
    if (/_pickaxe$/.test(name)) return runUpgrade(name.replace('_pickaxe', ''), false)
    const id = ++runId
    await withActivity('craft', id, async () => {
      try {
        const t = await ensureTable(id)
        say((await craftByName(name, 1, t)) ? `${name} bana diya.` : `${name} nahi ban paya (material kam hai).`)
      } catch (e) { say(`Craft error: ${e.message}`) }
    })
  }

  // ---------------- Stuck rescue ----------------
  async function unstuck(why) {
    if (unstucking) return
    unstucking = true
    try {
      log(`[stuck] rescue (${why})`)
      const p = owner()
      if (p && canOp() && (await tpToOwner())) { progress(); return }
      try { bot.pathfinder.stop() } catch {}
      const e = ownerEntity()
      const goal = e ? new goals.GoalNear(e.position.x, e.position.y, e.position.z, 2) : new goals.GoalY(Math.max(bot.entity.position.y + 12, 63))
      try { await gotoSafe(goal, 40000); progress(); return } catch {}
      say('Main phans gaya hoon. Mujhe OP do ya /tp karo (op ' + bot.username + ').')
      progress()
    } finally { unstucking = false }
  }
  function startWatch() {
    watchTimer = setInterval(() => {
      if (!activity || !bot.entity) return
      const pos = bot.entity.position
      if (lastPos && pos.distanceTo(lastPos) > 1.5) { progress(); lastPos = pos.clone() }
      if (!lastPos) lastPos = pos.clone()
      if (Date.now() - lastProgress > (cfg.stuckSeconds || 45) * 1000) { lastProgress = Date.now(); unstuck('no progress') }
    }, 5000)
  }

  // ---------------- Command execution ----------------
  function stopAll() {
    runId++; planToken++; task = null; activity = null; state.activity = null; state.task = '-'
    try { bot.pathfinder.setGoal(null); bot.pathfinder.stop() } catch {}
  }

  async function execute(c) {
    switch (c.action) {
      case 'stop': stopAll(); say('Ruk gaya.'); break
      case 'status': say(task ? `${task.type}: ${task.what} ${task.mined}/${task.target}. Pickaxe: ${bestPickName()}` : `Free hoon. Pickaxe: ${bestPickName()}, mined: ${stats.mined}, diya: ${stats.delivered}, OP: ${isOp === true ? 'haan' : isOp === false ? 'nahi' : '?'}`); break
      case 'inventory': { const top = items().sort((a, b) => b.count - a.count).slice(0, 8).map((i) => `${i.name} x${i.count}`).join(', '); say(top || 'Inventory khali hai.'); break }
      case 'give': { const id = ++runId; await withActivity('deliver', id, async () => { if (!(await deliver())) say('Dene ke liye kuch nahi ya aap door ho.') }); break }
      case 'come': {
        const id = ++runId; const e = ownerEntity()
        await withActivity('come', id, async () => {
          if (e && bot.entity.position.distanceTo(e.position) < 4) { say('Main yahin hoon!'); return }
          if (owner() && canOp() && (await tpToOwner())) { say('Aa gaya!'); return }
          const e2 = ownerEntity()
          if (e2) { say('Aa raha hoon!'); await gotoSafe(new goals.GoalNear(e2.position.x, e2.position.y, e2.position.z, 2), 40000, 'walk').catch(() => unstuck('come')) }
          else say('Aap mujhe dikh nahi rahe. Mujhe OP do (op ' + bot.username + ') ya paas aao.')
        })
        break
      }
      case 'follow': { runId++; const e = ownerEntity(); if (e) { bot.pathfinder.setGoal(new goals.GoalFollow(e, 2), true); say('Peeche aa raha hoon.') } else say('Aap mujhe dikh nahi rahe.'); break }
      case 'mine': await runMine(c.block, Math.max(1, Math.min(2000, c.count || 16)), c.silent); break
      case 'continue':
        if (lastMine && lastMine.mined < lastMine.target) await runMine(lastMine.what, lastMine.target - lastMine.mined, c.silent)
        else say('Kya mine karun? Jaise: "20 iron" ya "10 diamond".')
        break
      case 'upgrade': await runUpgrade(c.tier || 'iron', c.silent); break
      case 'craft': if (c.item) await craftItem(String(c.item).toLowerCase().replace(/[^a-z_]/g, '')); break
      case 'chat': break
    }
  }

  async function runPlan(steps) {
    const my = ++planToken
    for (const s of steps) {
      if (my !== planToken) break
      try { await execute(s) } catch (e) { log('[plan] ' + e.message); say(`Error: ${e.message}`); break }
    }
  }

  // ---------------- AI: Gemini / DeepSeek / ChatGPT / Claude (automatic fallback chain) ----------------
  // Keys are read ONLY from environment variables (never put keys in config.json / GitHub)
  const env = process.env
  const DEFS = {
    gemini: { key: env.GEMINI_API_KEY, model: env.GEMINI_MODEL || (cfg.ai && cfg.ai.geminiModel) || 'gemini-flash-latest' },
    deepseek: { key: env.DEEPSEEK_API_KEY, model: env.DEEPSEEK_MODEL || 'deepseek-chat', base: 'https://api.deepseek.com' },
    openai: { key: env.OPENAI_API_KEY, model: env.OPENAI_MODEL || 'gpt-4o-mini', base: 'https://api.openai.com/v1' },
    claude: { key: env.ANTHROPIC_API_KEY, model: env.AI_MODEL || (cfg.ai && cfg.ai.model) || 'claude-haiku-5-5' }
  }
  const ORDER = (cfg.ai && cfg.ai.order) || ['gemini', 'deepseek', 'openai', 'claude']
  const PROVIDERS = ORDER.filter((n) => DEFS[n] && DEFS[n].key)
  const AI_ON = !!(PROVIDERS.length && cfg.ai && cfg.ai.enabled)
  state.ai = AI_ON ? `ON (${PROVIDERS.join(' > ')})` : 'OFF (koi key nahi)'
  state.aiError = '-'
  if (AI_ON) log(`[ai] Smart mode ON: ${PROVIDERS.join(' > ')}`)
  else log('[ai] Koi API key nahi mili (GEMINI_API_KEY / DEEPSEEK_API_KEY / OPENAI_API_KEY) - sirf keyword commands chalenge')

  const SYSTEM = `You are the brain of a smart Minecraft mining bot. The owner may write in ANY language (Hindi, Hinglish, English, ...), with typos or slang. Understand the intent and answer in the owner's language, short and friendly (max 120 chars).
Reply with ONLY one JSON object, no markdown: {"reply":"text or empty","steps":[{"action":"mine|upgrade|craft|give|come|follow|stop|status|inventory|continue","block":"diamond|iron|gold|coal|copper|redstone|lapis|emerald|quartz|debris|wood|stone|sand|dirt|gravel|null","count":number|null,"tier":"wooden|stone|iron|diamond|null","item":"minecraft item name or null"}]}
Rules: "steps" is an ordered plan (can have several steps, e.g. upgrade to iron pickaxe, then mine 10 diamond, then give). Use "give" to hand all loot to the owner (the bot walks to the owner). "continue" resumes the previous mining job. "upgrade" crafts better pickaxes automatically (wood->stone->iron->diamond, the bot mines, crafts and smelts itself). If the owner just chats or the request is unclear, use an empty steps list and put your answer or a clarifying question in "reply". Never invent other actions. Output valid json only.`
  let lastAi = 0
  const history = []

  async function callProvider(name, userText, signal) {
    const d = DEFS[name]
    if (name === 'gemini') {
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${d.model}:generateContent`, {
        method: 'POST', signal,
        headers: { 'content-type': 'application/json', 'x-goog-api-key': d.key },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: SYSTEM }] },
          contents: [{ role: 'user', parts: [{ text: userText }] }],
          generationConfig: { responseMimeType: 'application/json', maxOutputTokens: 2048, temperature: 0.3 }
        })
      })
      if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 140)}`)
      const data = await res.json()
      const parts = (data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts) || []
      return parts.map((p) => p.text || '').join('')
    }
    if (name === 'claude') {
      const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST', signal,
        headers: { 'content-type': 'application/json', 'x-api-key': d.key, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ model: d.model, max_tokens: 600, system: SYSTEM, messages: [{ role: 'user', content: userText }] })
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const data = await res.json()
      return (data.content || []).map((c) => c.text || '').join('')
    }
    // DeepSeek and ChatGPT share the same OpenAI-style API
    const res = await fetch(`${d.base}/chat/completions`, {
      method: 'POST', signal,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${d.key}` },
      body: JSON.stringify({ model: d.model, messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: userText }], response_format: { type: 'json_object' } })
    })
    if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 140)}`)
    const data = await res.json()
    return (data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || ''
  }

  const ACTIONS = ['mine', 'upgrade', 'craft', 'give', 'come', 'follow', 'stop', 'status', 'inventory', 'continue']
  function cleanStep(s) {
    if (!s || !ACTIONS.includes(s.action)) return null
    const blk = s.block && s.block !== 'null' ? String(s.block).toLowerCase().replace(/[^a-z_]/g, '') : null
    const cnt = Number.isFinite(+s.count) && +s.count > 0 ? Math.min(2000, Math.floor(+s.count)) : null
    const tier = ['wooden', 'stone', 'iron', 'diamond'].includes(s.tier) ? s.tier : null
    return { action: s.action, block: blk, count: cnt, tier, item: s.item && s.item !== 'null' ? String(s.item) : null, silent: true }
  }
  function parseJsonLoose(raw0) {
    const raw = String(raw0 || '').replace(/```json|```/g, '').trim()
    const i = raw.indexOf('{'), j = raw.lastIndexOf('}')
    if (i < 0 || j < i) throw new Error('JSON nahi mila: ' + raw.slice(0, 80))
    return JSON.parse(raw.slice(i, j + 1))
  }

  async function aiParse(text) {
    if (!AI_ON) return null
    const wait = 1200 - (Date.now() - lastAi)
    if (wait > 0) await sleep(wait)
    lastAi = Date.now()
    const inv = items().sort((a, b) => b.count - a.count).slice(0, 12).map((i) => `${i.name}x${i.count}`).join(', ') || 'empty'
    const ctx = `Bot state: task=${task ? `${task.type} ${task.what} ${task.mined}/${task.target}` : 'idle'}; best pickaxe=${bestPickName()}; OP=${isOp}; unfinished mining=${lastMine && lastMine.mined < lastMine.target ? `${lastMine.what} ${lastMine.target - lastMine.mined} left` : 'none'}; inventory=${inv}.\nRecent owner messages: ${history.slice(-4).join(' | ') || 'none'}\nOwner now says: ${text.slice(0, 300)}`
    for (const name of PROVIDERS) {
      const ctrl = new AbortController(); const to = setTimeout(() => ctrl.abort(), 18000)
      try {
        const j = parseJsonLoose(await callProvider(name, ctx, ctrl.signal))
        const steps = (Array.isArray(j.steps) ? j.steps : []).map(cleanStep).filter(Boolean).slice(0, 6)
        state.aiError = '-'; state.aiUsed = name
        return { reply: j.reply ? String(j.reply).slice(0, 200) : null, steps }
      } catch (e) {
        state.aiError = `${name}: ${e.message}`.slice(0, 160)
        log(`[ai] ${name} fail -> ${e.message}  (agla provider try karta hoon)`)
      } finally { clearTimeout(to) }
    }
    return null
  }

  const seen = new Map()
  async function onMessage(username, message) {
    if (!username || username === bot.username || !isOwner(username)) return
    const key = norm(username) + '|' + norm(message)
    if (seen.has(key) && Date.now() - seen.get(key) < 4000) return
    seen.set(key, Date.now())
    const text = String(message).replace(/^[!\/.]/, '').trim()
    if (!text) return
    log(`[owner] ${username}: ${text}`)
    history.push(text); if (history.length > 8) history.shift()

    const quick = regexParse(text)
    if (quick && quick.action === 'stop') { await execute(quick); return }

    let plan = null
    const ai = await aiParse(text)
    if (ai) {
      if (ai.reply) say(ai.reply)
      plan = ai.steps
    } else {
      if (quick) plan = quick.action === 'plan' ? quick.steps : [quick]
      else { say(AI_ON ? 'AI se jawab nahi aaya (key/limit check karo), simple bolo: "mine 20 iron".' : 'Samjha nahi. Bolo: "mine 20 diamond", "loot do", "aao", "ruko".'); return }
    }
    if (plan && plan.length) runPlan(plan).catch((e) => log('[plan] ' + e.message))
  }

  bot.on('chat', (u, m) => onMessage(u, m))
  bot.on('whisper', (u, m) => onMessage(u, m))
  bot.on('messagestr', (msg) => { const m = msg.match(/^<([^>]+)>\s*(.+)$/); if (m) onMessage(m[1].replace(/§./g, ''), m[2]) })

  bot.once('spawn', () => {
    mvDig = new Movements(bot)
    mvDig.canDig = true; mvDig.allowSprinting = true; mvDig.maxDropDown = 3; mvDig.allowParkour = true; mvDig.allow1by1towers = true
    mvWalk = new Movements(bot)
    mvWalk.canDig = false; mvWalk.allowSprinting = true; mvWalk.maxDropDown = 4; mvWalk.allowParkour = true; mvWalk.allow1by1towers = false
    bot.pathfinder.setMovements(mvDig)
    bot.pathfinder.thinkTimeout = 15000
    setTimeout(applyGod, 2500)
    godTimer = setInterval(() => { if (isOp !== false) applyGod() }, 5 * 60000)
    if (cfg.godMode && isOp === null) setTimeout(() => { if (isOp === null) { isOp = true; state.op = 'YES (effects laga diye)' } }, 7000)
    startWatch()
    say(`Namaste ${OWNER}! Main taiyaar hoon. Kuch bhi bolo, jaise "20 iron la do", "pickaxe upgrade karo", "loot do".`)
    // idle auto-upgrade of tools
    if (cfg.autoUpgrade) setTimeout(() => { if (!task && !activity && bestRank() < TIER_NAMES.indexOf(cfg.autoUpgradeTo || 'iron')) runPlan([{ action: 'upgrade', tier: cfg.autoUpgradeTo || 'iron', silent: false }]) }, 40000)
  })
  bot.on('respawn', () => setTimeout(applyGod, 2000))
  bot.on('health', () => { if (bot.health < 8 && isOp !== true) autoEat() })
  bot.on('food', autoEat)
  bot.once('end', () => { clearInterval(godTimer); clearInterval(watchTimer); runId++; planToken++ })

  return { stopAll, _test: { tossList, bestRank, countItems, findPlaceSpot } }
}
module.exports.helpers = { regexParse, resolveBlocks, detectResource, norm, rankOfTool, neededRank }
