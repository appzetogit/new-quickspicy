#!/bin/bash
# Private end-to-end copy of the new-quick backend, isolated from staging:
# own database (nq_e2e), own Redis server (port 6390), own ports (5200/5201),
# no Firebase / Maps / SMS / email keys, uploads in its own folder.
set -euo pipefail
E2E=/opt/nq-e2e
SRC=/var/www/new-quick
export PATH=/opt/node22/bin:$PATH

pm2 delete e2e-api e2e-socket e2e-scheduler e2e-worker e2e-redis >/dev/null 2>&1 || true
rm -rf "$E2E" && mkdir -p "$E2E/uploads" "$E2E/redis"
git -C "$SRC" archive HEAD Backend deploy | tar -x -C "$E2E"
echo "code at $(git -C "$SRC" rev-parse --short HEAD)"
grep -rlE "_0x[0-9a-f]{4,}|\(global, ?require\)" "$E2E/Backend/src" "$E2E/Backend/package.json" && { echo PAYLOAD-FOUND; exit 1; } || echo payload-clean
cp -a "$SRC/Backend/node_modules" "$E2E/Backend/"

# Settings: keep secrets the code needs (JWT), drop every outside service.
grep -vE "^(DATABASE_URL|DATABASE_POOL_SIZE|NODE_ENV|PORT|HOST|SOCKET_PORT|FRONTEND_URL|CORS_ORIGINS|UPLOAD_STORAGE_ROOT|UPLOAD_BASE_URL|REDIS_URL|BULLMQ_ENABLED|USE_DEFAULT_OTP|GOOGLE_MAPS_API_KEY|FIREBASE_[A-Z_]*|VITE_FIREBASE_[A-Z_]*)=" "$SRC/Backend/.env" > "$E2E/Backend/.env"
PASS=$(cat /root/.secrets/newquick-db.pass)
cat >> "$E2E/Backend/.env" <<EOF
DATABASE_URL=postgresql://newquick:${PASS}@127.0.0.1:5432/nq_e2e
DATABASE_POOL_SIZE=10
NODE_ENV=staging
PORT=5200
HOST=127.0.0.1
SOCKET_PORT=5201
FRONTEND_URL=http://127.0.0.1:5200
UPLOAD_STORAGE_ROOT=$E2E/uploads
UPLOAD_BASE_URL=http://127.0.0.1:5200/uploads
REDIS_URL=redis://127.0.0.1:6390/0
BULLMQ_ENABLED=true
USE_DEFAULT_OTP=true
EOF

sudo -u postgres dropdb --if-exists nq_e2e
sudo -u postgres createdb -O newquick nq_e2e
sudo -u postgres psql -q -d nq_e2e -c "CREATE EXTENSION IF NOT EXISTS postgis; CREATE EXTENSION IF NOT EXISTS pgcrypto;"
cd "$E2E/Backend"
npx prisma generate >/dev/null 2>&1 && echo prisma-generated
npx prisma migrate deploy 2>&1 | tail -1
node prisma/apply-constraints.mjs 2>&1 | tail -1

cat > "$E2E/e2e.config.cjs" <<'EOF'
const B = '/opt/nq-e2e/Backend'
const NODE = '/opt/node22/bin/node'
const c = { cwd: B, interpreter: NODE, exec_mode: 'fork', instances: 1, autorestart: true, max_memory_restart: '400M' }
module.exports = { apps: [
  { name: 'e2e-redis', script: '/usr/bin/redis-server', interpreter: 'none', args: '--port 6390 --bind 127.0.0.1 --save "" --appendonly no --dir /opt/nq-e2e/redis', autorestart: true },
  { ...c, name: 'e2e-api', script: 'server.js', env: { PORT: 5200, SOCKET_PORT: 5201, SERVER_BACKGROUND_JOBS_ENABLED: 'false', SERVER_QUEUE_BOOTSTRAP_ENABLED: 'false' } },
  { ...c, name: 'e2e-socket', script: 'socket-server.js', env: { SOCKET_PORT: 5201 } },
  { ...c, name: 'e2e-scheduler', script: 'scripts/run-scheduled-jobs.js' },
  { ...c, name: 'e2e-worker', script: 'src/queues/workers/order.worker.js' },
] }
EOF
pm2 start "$E2E/e2e.config.cjs" >/dev/null
sleep 8
pm2 jlist | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{for(const p of JSON.parse(d))if(p.name.startsWith("e2e-"))console.log(p.name,p.pm2_env.status,"restarts",p.pm2_env.restart_time)})'
curl -s -o /dev/null -w "api %{http_code}\n" http://127.0.0.1:5200/api/v1/food/admin/cities
