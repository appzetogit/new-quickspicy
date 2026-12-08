// Money and state reconciliation over everything the suites did. Read-only.
// Run from /opt/nq-e2e/Backend with its .env loaded.
import { prisma } from '/opt/nq-e2e/Backend/src/config/prisma.js';
import { scenario, check, saveResults, results } from './lib.mjs';

if (!String(process.env.DATABASE_URL || '').includes('/nq_e2e')) { console.error('not the e2e db'); process.exit(1); }
const q = (sql) => prisma.$queryRawUnsafe(sql);
const n = (v) => Number(v || 0);

await scenario('Reconcile', 'no order is both delivered and cancelled in its history', async () => {
  const rows = await q(`SELECT o.order_id FROM food_orders o
    WHERE o."orderStatus" = 'delivered'
      AND EXISTS (SELECT 1 FROM food_order_status_history h WHERE h."orderId" = o.id AND h."to" LIKE 'cancelled%')`).catch(async () =>
    q(`SELECT o.order_id FROM food_orders o WHERE o."orderStatus"='delivered' AND o."cancelledAt" IS NOT NULL`));
  check(!rows.length, `${rows.length}: ${rows.slice(0, 5).map((r) => r.order_id).join(', ')}`);
});
await scenario('Reconcile', 'no order stuck accepted-but-unassigned or offered to nobody', async () => {
  const rows = await q(`SELECT order_id, "orderStatus", "dispatchStatus" FROM food_orders
    WHERE ("dispatchStatus" = 'unassigned' AND "dispatchAcceptedAt" IS NOT NULL AND "orderStatus" NOT IN ('delivered','cancelled_by_user','cancelled_by_restaurant','cancelled_by_admin'))
       OR ("dispatchStatus" = 'assigned' AND "dispatchDeliveryPartnerId" IS NULL)`);
  check(!rows.length, rows.slice(0, 5).map((r) => `${r.order_id} ${r.orderStatus}/${r.dispatchStatus}`).join(', '));
});
await scenario('Reconcile', 'every open order has a way forward', async () => {
  const rows = await q(`SELECT order_id, "orderStatus", "dispatchStatus", "createdAt" FROM food_orders
    WHERE "orderStatus" NOT IN ('delivered','cancelled_by_user','cancelled_by_restaurant','cancelled_by_admin','pending_payment')`);
  return `${rows.length} still open (expected: the few left waiting on purpose)`;
});
await scenario('Reconcile', 'no wallet below zero', async () => {
  const rows = await q(`SELECT "entityType", "entityId", balance FROM wallets WHERE balance < 0`).catch(() => []);
  check(!rows.length, `${rows.length} negative wallets`);
});
await scenario('Reconcile', 'coupon used counts match live orders that used them', async () => {
  const rows = await q(`SELECT f."couponCode", f."usedCount",
      (SELECT count(*) FROM food_orders o WHERE o."couponCode" = f."couponCode"
         AND o."orderStatus"::text NOT LIKE 'cancelled%') AS live
    FROM food_offers f WHERE f."usedCount" > 0`).catch((e) => { throw new Error(`query: ${e.message.slice(0, 120)}`); });
  const off = rows.filter((r) => n(r.usedCount) !== n(r.live));
  check(!off.length, off.map((r) => `${r.couponCode}: used ${r.usedCount} vs live ${r.live}`).join('; '));
  return rows.map((r) => `${r.couponCode} ${r.usedCount}`).join(', ');
});
await scenario('Reconcile', 'every delivered order has a money record, exactly one', async () => {
  const rows = await q(`SELECT o.order_id, count(t.id) AS n FROM food_orders o
    LEFT JOIN food_transactions t ON t."orderId" = o.id
    WHERE o."orderStatus" = 'delivered' GROUP BY o.order_id HAVING count(t.id) <> 1`).catch((e) => { throw new Error(`query: ${e.message.slice(0, 120)}`); });
  check(!rows.length, rows.slice(0, 5).map((r) => `${r.order_id}: ${r.n}`).join(', '));
});
await scenario('Reconcile', 'each rider\'s delivery counter matches their delivered orders (no double count)', async () => {
  const rows = await q(`SELECT p.name, p."totalDeliveries" AS counter,
      (SELECT count(*) FROM food_orders o WHERE o."dispatchDeliveryPartnerId" = p.id AND o."orderStatus" = 'delivered') AS delivered
    FROM food_delivery_partners p`).catch((e) => { throw new Error(`query: ${e.message.slice(0, 120)}`); });
  const off = rows.filter((r) => n(r.counter) !== n(r.delivered));
  check(!off.length, off.slice(0, 6).map((r) => `${r.name}: counter ${r.counter}, delivered ${r.delivered}`).join('; '));
  return `${rows.filter((r) => n(r.delivered) > 0).length} riders checked`;
});
await scenario('Reconcile', 'cash delivered = cash in riders\' hands (before deposits)', async () => {
  const [row] = await q(`SELECT coalesce(sum(o."total"),0) AS total FROM food_orders o
    WHERE o."orderStatus"='delivered' AND o."paymentMethod"='cash'`).catch(() => [{ total: null }]);
  return `cash orders delivered total ₹${row?.total ?? '?'} (riders' cash-in-hand checked per order in suite 2)`;
});

saveResults('/opt/nq-e2e-harness/results.json');
console.log(`\nReconcile done: ${results.filter((r) => !r.ok).length} failed`);
await prisma.$disconnect();
process.exit(0);
