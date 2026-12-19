/**
 * Adds what the old app recorded after its data was copied (19 Dec 2026, 18:15)
 * to the new app, without replacing anything. Run through
 * deploy/scripts/add-old-records.sh, which builds the two databases compared:
 *   before = the old data at the copy, now = the old data as it is now.
 *
 * Only finished orders are added (OPEN_ORDERS lists the open ones), so it is
 * run again when those are done; a second run adds nothing twice. One
 * transaction, rolled back unless every check passes and --apply is given.
 */
import pg from 'pg';

const APPLY = process.argv.includes('--apply');
const { PGBASE, BEFORE, NOW, TARGET } = process.env;
const open = new Set((process.env.OPEN_ORDERS || '').split(',').filter(Boolean));
const connect = async (db) => {
    const c = new pg.Client({ connectionString: `${PGBASE}/${db}` });
    await c.connect();
    await c.query("set timezone='UTC'");
    return async (sql, args) => (await c.query(sql, args)).rows;
};
const [before, now, live] = await Promise.all([BEFORE, NOW, TARGET].map(connect));
const ORDER_TABLES = ['food_order_items', 'food_order_status_history', 'food_transactions'];
const fail = (message) => { throw new Error(message); };

const columns = async (table) => (await live(
    `select column_name c from information_schema.columns where table_schema='public' and table_name=$1 and is_generated='NEVER'`, [table],
)).map((r) => `"${r.c}"`);
const read = async (db, table, where, args) => (await db(`select to_jsonb(x) j from "${table}" x where ${where}`, args)).map((r) => r.j);
const insert = async (table, rows) => {
    if (!rows.length) return;
    const cols = (await columns(table)).join(',');
    const done = await live(`insert into "${table}" (${cols}) select ${cols} from jsonb_populate_recordset(null::"${table}", $1::jsonb) returning 1`, [JSON.stringify(rows)]);
    if (done.length !== rows.length) fail(`${table}: ${done.length} of ${rows.length} added`);
};
const overwrite = async (table, row) => {
    const cols = (await columns(table)).filter((c) => c !== '"id"');
    await live(`update "${table}" t set ${cols.map((c) => `${c}=s.${c}`).join(',')} from jsonb_populate_record(null::"${table}", $1::jsonb) s where t.id=s.id`, [JSON.stringify(row)]);
};
const byKey = (rows, key) => new Map(rows.map((r) => [key(r), r]));

await live('begin');
let ok = false;
try {
    await live("select pg_advisory_xact_lock(hashtext('add-old-records'))");

    // Money that moved in the old app outside orders needs a person to look.
    const walletKey = (w) => `${w.entityType}|${w.entityId}`;
    const [walletsBefore, walletsNow] = await Promise.all([before, now].map(async (db) => byKey(await read(db, 'wallets', 'true'), walletKey)));
    const moved = [...walletsNow].filter(([k, w]) => walletsBefore.has(k) && ['balance', 'cashInHand', 'lockedAmount'].some((c) => Number(w[c]) !== Number(walletsBefore.get(k)[c])));
    if (moved.length) fail(`wallets changed in the old app, add by hand first: ${moved.map(([k]) => k).join(', ')}`);

    const ordersBefore = byKey(await read(before, 'food_orders', 'true'), (o) => o.id);
    const ordersNow = await read(now, 'food_orders', 'true');
    const changed = ordersNow.filter((o) => !open.has(o.order_id) && ordersBefore.get(o.id)?.orderStatus !== o.orderStatus);
    const liveOrders = byKey(await read(live, 'food_orders', 'id = any($1)', [changed.map((o) => o.id)]), (o) => o.id);
    const added = changed.filter((o) => !liveOrders.has(o.id));
    const updated = changed.filter((o) => liveOrders.has(o.id) && liveOrders.get(o.id).orderStatus !== o.orderStatus);
    for (const o of updated) {
        if (liveOrders.get(o.id).orderStatus !== ordersBefore.get(o.id)?.orderStatus) fail(`${o.order_id} was changed in the new app`);
    }

    // Customers: new ones are added; one whose phone is already here is the same person.
    const usersBefore = byKey(await read(before, 'food_users', 'true'), (u) => u.id);
    const usersNow = await read(now, 'food_users', 'true');
    const liveByPhone = byKey(await live('select id, phone from food_users'), (u) => u.phone);
    const liveIds = new Set([...liveByPhone.values()].map((u) => u.id));
    const sameAs = new Map();
    const newUsers = [];
    for (const u of usersNow.filter((x) => !usersBefore.has(x.id) && !liveIds.has(x.id))) {
        if (liveByPhone.has(u.phone)) sameAs.set(u.id, liveByPhone.get(u.phone).id);
        else newUsers.push(u);
    }
    await insert('food_users', newUsers);
    const newIds = newUsers.map((u) => u.id);
    await insert('food_user_addresses', await read(now, 'food_user_addresses', '"userId" = any($1)', [newIds]));
    await insert('wallets', await read(now, 'wallets', `"entityType"::text='user' and "entityId" = any($1)`, [newIds]));
    await insert('transactions', await read(now, 'transactions', `"entityType"::text='user' and "entityId" = any($1)`, [newIds]));

    // Accounts deleted in the old app, unless the person is using the new app
    // or signed up again.
    const back = new Set(sameAs.values());
    let deleted = 0;
    for (const u of usersNow) {
        const was = usersBefore.get(u.id);
        if (!was || was.deletedAt || !u.deletedAt || back.has(u.id)) continue;
        const done = await live(
            `update food_users set phone=$2, "isActive"=false, "deletedAt"=$3 where id=$1 and phone=$4 and "deletedAt" is null
             and not exists (select 1 from food_refresh_tokens t where t."userId"=$1) and not exists (select 1 from food_orders o where o."userId"=$1 and o."createdAt">$3) returning 1`,
            [u.id, u.phone, u.deletedAt, was.phone],
        );
        deleted += done.length;
    }

    // Orders with their items, history and money record.
    const owner = (row) => (sameAs.has(row.userId) ? { ...row, userId: sameAs.get(row.userId) } : row);
    await insert('food_orders', added.map(owner));
    for (const o of updated) await overwrite('food_orders', owner(o));
    await live('delete from food_order_status_history where "orderId" = any($1)', [updated.map((o) => o.id)]);
    for (const table of ORDER_TABLES) {
        const rows = await read(now, table, '"orderId" = any($1)', [added.map((o) => o.id)]);
        await insert(table, rows.map(owner));
    }
    await insert('food_order_status_history', await read(now, 'food_order_status_history', '"orderId" = any($1)', [updated.map((o) => o.id)]));
    for (const row of await read(now, 'food_transactions', '"orderId" = any($1)', [updated.map((o) => o.id)])) await overwrite('food_transactions', owner(row));

    // Old orders count as already paid out to the restaurant, so the settlement
    // that says so grows with them.
    const settledBefore = byKey(await read(before, 'settlements', 'true'), (s) => s.id);
    const settledLive = byKey(await read(live, 'settlements', 'true'), (s) => s.id);
    let settlements = 0;
    for (const s of await read(now, 'settlements', 'true')) {
        if (settledBefore.has(s.id) && Number(settledBefore.get(s.id).amount) === Number(s.amount)) continue;
        const here = settledLive.get(s.id);
        if (here && Number(here.amount) === Number(s.amount)) continue;
        if (here) await live('update settlements set amount=$2, "periodEnd"=$3 where id=$1', [s.id, s.amount, s.periodEnd]);
        else await insert('settlements', [s]);
        settlements += 1;
    }

    // ----- checks, against the old data
    const ids = changed.map((o) => o.id);
    const COUNTS = `select count(*)::int n, count(*) filter (where "orderStatus"::text='delivered')::int delivered from food_orders where id = any($1)`;
    const same = async (name, sql) => {
        const [a, b] = await Promise.all([now(sql, [ids]), live(sql, [ids])]);
        if (JSON.stringify(a) !== JSON.stringify(b)) fail(`${name}: old ${JSON.stringify(a)}, new ${JSON.stringify(b)}`);
        console.log(`  ok   ${name}: ${JSON.stringify(a[0])}`);
    };
    await same('orders', COUNTS);
    await same('money per order', `select count(*)::int n, sum("totalCustomerPaid")::text paid, sum("restaurantShare")::text share, sum("platformNetProfit")::text profit from food_transactions where "orderId" = any($1)`);
    await same('items', 'select count(*)::int n from food_order_items where "orderId" = any($1)');
    await same('history lines', 'select count(*)::int n from food_order_status_history where "orderId" = any($1)');
    console.log(`orders added ${added.length}, updated ${updated.length}; customers added ${newUsers.length}, already here ${sameAs.size}, deleted ${deleted}; settlements ${settlements}; still open, left out ${open.size}`);
    ok = true;
} catch (error) {
    console.log(`FAILED, nothing changed: ${error.message}${error.detail ? ` (${error.detail})` : ''}`);
}
await live(ok && APPLY ? 'commit' : 'rollback');
console.log(ok && APPLY ? 'SAVED' : 'ROLLED BACK');
process.exit(ok ? 0 : 1);
