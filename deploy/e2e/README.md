# End-to-end test run

Drives the backend the way the apps do: customers order, restaurants accept,
riders get live offers over Socket.IO and deliver, admins assign and cancel.
106 scenarios: ordering, add-ons, coupons, dispatch, cohorts, delivery, money, failures,
a 50-order load test and a money/state reconciliation.

It runs against a **private copy** of the backend on the server, never against
staging data:

| | Private copy | Staging |
|---|---|---|
| Code | `/opt/nq-e2e` (git archive of the deployed commit) | `/var/www/new-quick` |
| Database | `nq_e2e` | `newquick` |
| Redis | own server on `127.0.0.1:6390` | shared, db 5 |
| Ports | 5200 (API), 5201 (socket), localhost only | 5100 / 5101 |
| pm2 | `e2e-*` | `nq-*` |
| Outside services | none (no Firebase, Maps, SMS, email, Razorpay) | as configured |

The own Redis server matters: the Socket.IO Redis adapter uses one fixed
channel name in every Redis database, so sharing Redis would send test events
to real riders.

## Run it (on the server, as root)

```sh
mkdir -p /opt/nq-e2e-harness && cp deploy/e2e/* /opt/nq-e2e-harness/
cd /opt/nq-e2e-harness && npm init -y >/dev/null && npm i socket.io-client@4.8.1
bash setup.sh                 # first time, or after a deploy: fresh copy of the code
nohup bash runall.sh > runall.log 2>&1 &   # about 30 minutes
tail -f runall.log            # ends with "TOTAL n scenarios, m failed"
pm2 stop e2e-api e2e-socket e2e-scheduler e2e-worker e2e-redis   # free the memory after
```

`runall.sh` resets the database (`reset.sh`), seeds it (`seed.mjs`), runs
`suite1.mjs`, `suite2.mjs`, `suite3.mjs`, `load.mjs` and `recon.mjs`, and collects every
result in `results.json`. Each script can also be run on its own;
`suite3.mjs`, `load.mjs`, `recon.mjs` and `seed.mjs` need the copy's `.env` loaded
(`cd /opt/nq-e2e/Backend && set -a && . ./.env && set +a`) and refuse to
touch any database but `nq_e2e`.

The private copy uses the fixed test OTP, a 15-second rider accept window and
no rate limiting. Not covered: real Razorpay payments (needs test-mode keys),
push notifications, rate limits, and the app screens themselves.
