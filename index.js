// Minecraft JAVA smart miner bot (Aternos / Paper) - mineflayer + pathfinder (+ optional Claude AI)
const mineflayer = require('mineflayer')
const attachMiner = require('./miner')
const mc = require('minecraft-protocol')
const http = require('http')
const dns = require('dns').promises
const fs = require('fs')
const path = require('path')

const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'))
// Environment variables override config.json (handy on Railway)
const NAME = cfg.name || 'Java AFK Bot'
const HOST = (process.env.MC_HOST || cfg.host).trim()
const PORT = parseInt(process.env.MC_PORT || cfg.port, 10)
const USERNAME = process.env.MC_USERNAME || cfg.botName
cfg.owner = process.env.MC_OWNER || cfg.owner
if (process.env.MC_GODMODE) cfg.godMode = process.env.MC_GODMODE === 'true'
const VERSION = process.env.MC_VERSION || cfg.version || false
const PASSWORD = process.env.MC_PASSWORD || cfg.autoLoginPassword || ''
const RECONNECT_MS = (cfg.reconnectSeconds || 20) * 1000
const AFK = cfg.antiAfk || { enabled: true, intervalSeconds: 12 }
const CHAT = cfg.chatMessages || { enabled: false }

const state = {
  status: 'starting', connected: false, startedAt: Date.now(), joinedAt: null,
  attempts: 0, lastError: '-', ip: '-', ping: '-', pos: '-', task: '-', op: 'unknown', mined: 0, ai: '-', aiError: '-', activity: null
}
let bot = null, timers = [], failures = 0, reconnecting = false

const log = (...a) => console.log(new Date().toISOString(), ...a)
const clearTimers = () => { timers.forEach(t => clearInterval(t)); timers = [] }

async function diagnose() {
  try {
    const r = await dns.lookup(HOST)
    state.ip = r.address
    log(`[diag] DNS ok: ${HOST} -> ${r.address}`)
  } catch (e) {
    state.ip = 'DNS FAILED'
    log(`[diag] DNS FAILED for "${HOST}" (${e.code}) -> address galat hai, Aternos se Copy karke daalo`)
    return
  }
  try {
    const p = await mc.ping({ host: HOST, port: PORT })
    const desc = typeof p.description === 'string' ? p.description : (p.description && p.description.text) || ''
    state.ping = `OK | server version ${p.version && p.version.name} (protocol ${p.version && p.version.protocol}) | players ${p.players && p.players.online}/${p.players && p.players.max}`
    log(`[diag] Server ping OK -> ${state.ping} ${desc ? '| ' + desc : ''}`)
  } catch (e) {
    state.ping = 'NO REPLY'
    log(`[diag] Server ping failed (${e.code || e.message}) -> server Offline hai ya port galat hai (Aternos Connect box wala port daalo)`)
  }
}

function scheduleReconnect(reason) {
  if (reconnecting) return
  reconnecting = true
  clearTimers()
  try { bot && bot.removeAllListeners() } catch {}
  try { bot && bot.end() } catch {}
  bot = null
  state.connected = false; state.joinedAt = null; state.lastError = reason
  failures++
  const wait = Math.min(RECONNECT_MS * (1 + (failures - 1) * 0.5), 120000)
  state.status = `Disconnected - retry in ${Math.round(wait / 1000)}s`
  log(`${state.status} (${reason})`)
  setTimeout(() => { reconnecting = false; connect() }, wait)
}

async function connect() {
  state.attempts++
  state.status = 'Connecting...'
  log(`Connecting to ${HOST}:${PORT} as ${USERNAME} (version=${VERSION || 'auto'})`)
  if (failures === 0 || failures % 5 === 0) await diagnose()

  try {
    bot = mineflayer.createBot({
      host: HOST, port: PORT, username: USERNAME, auth: 'offline',
      version: VERSION, hideErrors: false, checkTimeoutInterval: 60000
    })
  } catch (e) { return scheduleReconnect('create error: ' + e.message) }
  try { attachMiner(bot, cfg, log, state) } catch (e) { log('miner attach error:', e.message) }

  bot.once('spawn', () => {
    failures = 0
    state.connected = true; state.joinedAt = Date.now(); state.status = 'ONLINE (in game)'
    log('Bot spawned - AFK mode on')
    clearTimers()

    timers.push(setInterval(() => {
      if (bot && bot.entity) {
        const p = bot.entity.position
        state.pos = `${p.x.toFixed(1)}, ${p.y.toFixed(1)}, ${p.z.toFixed(1)}`
      }
    }, 5000))

    if (AFK.enabled) {
      timers.push(setInterval(() => {
        if (!bot || !bot.entity) return
        if ((state.task && state.task !== '-') || state.activity) return // busy
        if (bot.pathfinder && bot.pathfinder.isMoving()) return
        try {
          bot.look(Math.random() * Math.PI * 2, (Math.random() - 0.5) * 0.8, false)
          bot.swingArm('right')
          bot.setControlState('jump', true)
          setTimeout(() => { try { bot && bot.setControlState('jump', false) } catch {} }, 300)
        } catch (e) { log('anti-afk error:', e.message) }
      }, (AFK.intervalSeconds || 12) * 1000))
    }

    if (CHAT.enabled && CHAT.messages && CHAT.messages.length) {
      let i = 0
      timers.push(setInterval(() => {
        try { bot && bot.chat(CHAT.messages[i++ % CHAT.messages.length]) } catch {}
      }, (CHAT.intervalMinutes || 10) * 60000))
    }
  })

  // Optional auto login for servers with AuthMe-type plugins
  bot.on('messagestr', (msg) => {
    if (!PASSWORD) return
    const m = msg.toLowerCase()
    if (m.includes('/register')) bot.chat(`/register ${PASSWORD} ${PASSWORD}`)
    else if (m.includes('/login')) bot.chat(`/login ${PASSWORD}`)
  })
  bot.on('messagestr', (msg) => { if (msg.trim()) log('[chat]', msg) })

  bot.on('death', () => log('Bot died - respawning'))
  bot.on('kicked', (r) => scheduleReconnect('kicked: ' + (typeof r === 'string' ? r : JSON.stringify(r)).slice(0, 200)))
  bot.on('end', (r) => scheduleReconnect('connection ended: ' + (r || 'unknown')))
  bot.on('error', (e) => scheduleReconnect('error: ' + (e && e.message || e)))
}

// ---------- Dashboard ----------
const fmt = (s) => `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m ${s % 60}s`
const snapshot = () => ({
  server: `${HOST}:${PORT}`, status: state.status, connected: state.connected,
  uptime: fmt(Math.floor((Date.now() - state.startedAt) / 1000)),
  inGame: state.joinedAt ? fmt(Math.floor((Date.now() - state.joinedAt) / 1000)) : '-',
  position: state.pos, task: state.task, op: state.op, ai: state.ai, aiError: state.aiError, mined: state.mined, owner: cfg.owner, attempts: state.attempts, ip: state.ip, ping: state.ping, lastError: state.lastError
})
const PAGE = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${NAME}</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>body{font-family:system-ui,sans-serif;background:#0f172a;color:#f8fafc;margin:0;padding:20px;display:flex;justify-content:center}
.c{background:#1e293b;border:1px solid #334155;border-radius:16px;padding:24px;width:100%;max-width:420px}
h1{font-size:22px;color:#ccfbf1;margin:0 0 16px}.card{background:#0f172a;border-left:5px solid #2dd4bf;border-radius:10px;padding:12px;margin:10px 0}
.l{font-size:11px;color:#94a3b8;text-transform:uppercase;letter-spacing:1px}.v{font-size:15px;font-weight:600;color:#2dd4bf;margin-top:4px;word-break:break-word}
.dot{display:inline-block;width:12px;height:12px;border-radius:50%;margin-right:8px;background:#ef4444}.on{background:#22c55e}</style></head>
<body><div class="c"><h1><span id="d" class="dot"></span>${NAME}</h1><div id="cards"></div></div>
<script>const rows=[['Status','status'],['Server','server'],['Bot uptime','uptime'],['In game for','inGame'],['Task','task'],['Total mined','mined'],['OP / God mode','op'],['Smart AI','ai'],['AI error','aiError'],['Owner','owner'],['Position','position'],['Attempts','attempts'],['Server IP','ip'],['Ping','ping'],['Last error','lastError']];
async function u(){try{const s=await (await fetch('/api/status')).json();document.getElementById('d').className='dot'+(s.connected?' on':'');
document.getElementById('cards').innerHTML=rows.map(r=>'<div class="card"><div class="l">'+r[0]+'</div><div class="v">'+s[r[1]]+'</div></div>').join('')}catch(e){}}
u();setInterval(u,3000)</script></body></html>`

http.createServer((req, res) => {
  if (req.url.startsWith('/api/status')) {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    return res.end(JSON.stringify(snapshot()))
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
  res.end(PAGE)
}).listen(process.env.PORT || 3000, () => log(`Dashboard on port ${process.env.PORT || 3000}`))

process.on('uncaughtException', (e) => { log('uncaught:', e.message); scheduleReconnect('crash: ' + e.message) })
process.on('unhandledRejection', (e) => { log('unhandled:', e && e.message || e) })

connect()
