#!/bin/bash
# Fresh e2e database and Redis, same code; reseeds world.json.
set -euo pipefail
export PATH=/opt/node22/bin:$PATH
cd /opt/nq-e2e/Backend
pm2 stop e2e-api e2e-socket e2e-scheduler e2e-worker >/dev/null 2>&1 || true
sudo -u postgres dropdb --if-exists nq_e2e
sudo -u postgres createdb -O newquick nq_e2e
sudo -u postgres psql -q -d nq_e2e -c "CREATE EXTENSION IF NOT EXISTS postgis; CREATE EXTENSION IF NOT EXISTS pgcrypto;"
npx prisma migrate deploy >/dev/null 2>&1 && echo migrated
node prisma/apply-constraints.mjs >/dev/null 2>&1 && echo constraints
redis-cli -p 6390 flushall >/dev/null && echo redis-flushed
set -a; . ./.env; set +a
node /opt/nq-e2e-harness/seed.mjs 2>&1 | grep seeded
pm2 start e2e-api e2e-socket e2e-scheduler e2e-worker >/dev/null
sleep 8
pm2 jlist | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{for(const p of JSON.parse(d))if(p.name.startsWith("e2e-"))console.log(p.name,p.pm2_env.status,p.pm2_env.pm_exec_path.split("/").slice(-2).join("/"))})'
