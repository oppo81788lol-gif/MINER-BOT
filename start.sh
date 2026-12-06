#!/data/data/com.termux/files/usr/bin/bash
# Keeps the bot running forever (auto-restart)
termux-wake-lock 2>/dev/null
cd "$(dirname "$0")"
[ -d node_modules ] || npm install
while true; do
  node index.js
  echo "Bot stopped, restarting in 10s..."
  sleep 10
done
