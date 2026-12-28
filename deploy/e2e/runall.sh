#!/bin/bash
# Full run on a fresh database: suites, load, reconciliation.
cd /opt/nq-e2e-harness
bash reset.sh > reset.log 2>&1 || { cat reset.log; exit 1; }
rm -f results.json
N=/opt/node22/bin/node
$N suite1.mjs 2>&1 | grep -E "^(PASS|FAIL)|done|Error|error:"
$N suite2.mjs 2>&1 | grep -E "^(PASS|FAIL)|done|Error|error:"
( cd /opt/nq-e2e/Backend && set -a && . ./.env && set +a && $N /opt/nq-e2e-harness/suite3.mjs 2>&1 | grep -E "^(PASS|FAIL)|done|Error|error:" )
( cd /opt/nq-e2e/Backend && set -a && . ./.env && set +a && $N /opt/nq-e2e-harness/suitecr.mjs 2>&1 | grep -E "^(PASS|FAIL)|done|Error|error:" )
( cd /opt/nq-e2e/Backend && set -a && . ./.env && set +a && $N /opt/nq-e2e-harness/load.mjs 2>&1 | grep -E "^(PASS|FAIL)|done|Error|error:" )
( cd /opt/nq-e2e/Backend && set -a && . ./.env && set +a && $N /opt/nq-e2e-harness/recon.mjs 2>&1 | grep -E "^(PASS|FAIL)|done|Error|error:" )
$N -e 'const r=require("/opt/nq-e2e-harness/results.json");console.log(`TOTAL ${r.length} scenarios, ${r.filter(x=>!x.ok).length} failed`)'
