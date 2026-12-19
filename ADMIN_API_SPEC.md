# Admin API — additions

New admin endpoints, for the admin panel or any admin tool. All are under
`/api/v1/food/admin`, need an admin Bearer token, and return
`{ success, message, data }`. Sub-admins need the permission shown.

## Business verticals (Food, Home Food, …) — `restaurant_management`

| Method | Path | Body / query | Returns |
|---|---|---|---|
| GET | `/verticals` | `?includeInactive=true` | `{ verticals: [{ id, name, nameTe, slug, description, image, isDefault, isActive, sortOrder, restaurantCount }] }` |
| POST | `/verticals` | `{ name, nameTe?, description?, image?, isDefault?, isActive?, sortOrder? }` | `{ vertical }` |
| PATCH | `/verticals/:id` | any of the above | `{ vertical }` |
| DELETE | `/verticals/:id` | — | `{ deleted, deactivated, restaurantCount }` |
| PUT | `/restaurants/:id/verticals` | `{ verticalIds: ["…"] }` | `{ restaurant: { id, restaurantName, verticalIds } }` |

- Names are unique ignoring case and spacing.
- Exactly one vertical is the default ("Food" out of the box). Restaurants with no verticals belong to it. Making another one default moves the flag; the default cannot be deleted, switched off or un-defaulted directly.
- DELETE on a vertical restaurants still use switches it off instead (`deactivated: true`). An unused one is removed, and categories/products pointing at it fall back to "no vertical".
- `PUT .../verticals` replaces the list. `[]` puts the restaurant back in the default vertical. Unknown or switched-off ids are refused.

## Outlets of one brand — `restaurant_management`

| Method | Path | Body | Returns |
|---|---|---|---|
| PUT | `/restaurants/:id/outlets` | `{ outletIds: ["…"] }` | `{ outletGroupId, outlets: [{ id, restaurantName, area, city, status }] }` |
| DELETE | `/restaurants/:id/outlets` | — | `{ outletGroupId, outlets }` (what is left) |

- PUT links `:id` and the listed restaurants into one group, keeping `:id`'s group if it already has one. Restaurants in another group move into this one.
- DELETE takes `:id` out of its group. A group left with a single restaurant is dissolved.
- Customers see the other outlets at `GET /food/restaurant/restaurants/:id/outlets`. List cards carry `outletCount`.

## Cities — `system_settings` (changes: super admin only)

A **city has many zones**. Cities are made on Admin → Cities (`/admin/food/cities`); a city's page shows all its zones on one map, with Add Zone for that city and a link to its cohorts. Zone Setup lists zones grouped under their city. The zone form only picks an existing city (`cityId`); it no longer creates one.

| Method | Path | Body / query | Returns |
|---|---|---|---|
| GET | `/cities` | `?q&isActive=true&limit` | `{ cities: [city] }` |
| GET | `/cities/:id` | — | `{ city: { …city, zones: [{ id, name, isActive, color, coordinates, restaurantCount, riderCount, cohort: { id, code, name } \| null }] } }` |
| POST | `/cities` | `{ name, state? }` | `{ city }` |
| PATCH | `/cities/:id` | any of `{ name, state, isActive }` | `{ city }` — renaming also renames the city on its zones |
| DELETE | `/cities/:id` | — | `{ id }` |

`city` = `{ id, name, state, isActive, zoneCount, activeZoneCount, cohortCount, createdAt, updatedAt }`. Counts leave out deleted zones and cohorts.

- Names are unique ignoring case and spaces ("Indore" and " indore " are one city). Max 80 characters.
- A switched-off city takes no new zones ("… is switched off. Switch it on in Cities before adding zones to it.") or cohorts. Its existing zones keep working until each zone is switched off.
- Delete is refused while the city has zones, and also when it only has deleted zones or cohorts that past orders and reports still refer to: switch it off instead.
- A sub-admin sees only their own cities, read-only.

## Zones — `zone_setup` / `delivery_management`

**Zones are flat (Dec 2026):** each city has its own zones, and cohorts group them for riders. A zone can't be drawn inside another: POST/PUT `/zones` and POST `/zones/bulk` with a non-null `parentZoneId` are 400 "Zones can't be drawn inside other zones. Draw it as a zone of its own and group zones with a cohort." (`parentZoneId: null` is still accepted.) Every small zone that existed was made a zone of its own by migration `20261202100000_flat_zones`; where it overlaps the zone it used to be inside, a point is matched to the smaller zone. The rest of this section describes the old small-zone rules, which only apply to rows that still have a `parentZoneId`.

(Old rules.) A zone with `parentZoneId` is a **small zone** inside a **main zone** (one level only). Customers order anywhere in the main zone. A small zone only decides which riders get an order: the restaurant's small zone, and only riders who serve it (never widened). Settings left blank on a small zone (COD, online payment, delivery/platform fee, surge, dispatch mode, home settings) follow the main zone, then the platform. Pausing a main zone pauses its small zones; coupons, banners, categories and incentive offers set on a main zone also cover its small zones; report zone filters on a main zone include its small zones.

| Method | Path | Body / query | Returns |
|---|---|---|---|
| GET | `/zones` | `?kind=main|small`, `?parentZoneId=` | each zone adds `parentZoneId`, `parentZone: { id, name }`, `smallZoneCount`, `kind: "main"|"small"|"zone"`, `riderCount` (riders with it as home or service zone, not deleted; the number that blocks delete), `activeRiderCount` (of those, approved), `restaurantCount`. The response adds `summary: { total, active, inactive }` over the same filters, ignoring `isActive`. `GET /zones/:id` adds the same three counts. |
| POST / PUT | `/zones`, `/zones/:id` | `parentZoneId` (null = main zone) | 400 if the small zone is outside its main zone, overlaps a sibling, or the main zone would no longer contain its small zones; if the name is already used in the city (any case); if the boundary crosses itself; if a zone overlaps any other zone, of any city; if it is smaller than 0.01 km² ("too small"); if the name is over 80 characters (spaces are trimmed and runs of spaces made one before saving and comparing). Saves of one city run one at a time, so two admins saving at once cannot both slip past the name and overlap checks. Saving a zone also gives it restaurants with no zone that lie inside it. An update returns `{ zone, restaurantsMoved, restaurantsOutside }`: `restaurantsOutside` lists `{ id, name }` of the zone's restaurants now outside its boundary when the shape changed (they keep the zone). An update that changes nothing returns `{ zone, restaurantsMoved: 0, unchanged: true }` and writes nothing. A deleted zone: 400 "This zone is no longer available." PUT/PATCH may send `expectedUpdatedAt` (the zone's `updatedAt` when the form opened); if the zone was saved since, 409 "Someone else saved this zone at <time>, after you opened it. Reload the page…" and nothing is written. Without it there is no check. |
| POST | `/zones/bulk` | `{ cityId | city+createCity | parentZoneId, country?, unit?, codEnabled?, codMinDeliveredOrders?, zones: [{ name, color?, coordinates }] }` (max 50; the place and settings are shared) | 201 `{ zones, restaurantsMoved }`, all saved together. Or 400 `{ data: { errors: [{ index, name, message }] } }` and nothing saved: each draft is checked on its own (name, points, colour, crossed edges, name taken in the city), against the others (same name, overlap) and against saved zones (overlap, inside the main zone). |
| GET | `/zones/:id/dependencies` | — | `{ zoneId, name, riders, ongoingOrders, smallZones, restaurants, canDelete }`, for the delete confirmation. 404 if deleted. |
| DELETE | `/zones/:id` | — | Archives the zone (`deletedAt` set, switched off; past orders keep it; its name can be reused). 400 while it has small zones, riders assigned (home or service zone), orders in progress, or (main zone) restaurants. A small zone's restaurants move to its main zone. 404 if already deleted. |
| PATCH | `/delivery/:id/service-area` | `{ zoneId?, serviceZoneIds? }` | `{ rider: { id, name, zoneId, serviceZoneIds } }` — all in one main zone |

Add / Edit Deliveryman take `zoneId` (home zone) and `serviceZoneIds` (JSON list in multipart) the same way. A zone newly given to a rider must exist, be switched on, and be in the rider's city (zones with no city are not checked); changing a rider's city requires zones in the new city. Deleted zones are refused. While the rider has an order assigned or accepted and not yet delivered or cancelled, any change to their zones is 400 "This rider has an order in progress (<order id>). Change their zones after it is delivered or cancelled." Re-sending the zones they already have is not a change.

Every zone has `color` (`"#RRGGBB"`, capitals). POST/PUT take `color` as a HEX code (`#abc` is expanded); anything else is 400 "Zone colour must be a HEX code like #FF6B00". A zone created without one gets the next colour of the palette in its city (`#FF6B00`, `#2878D0`, `#2E9D58`, `#8755B5`, `#E74C3C`, then five more). Changing the colour changes nothing else. Zones listed for riders (`/cohorts` zone lists, rider service area) include `color`.

Zone creates, edits and deletes, and every change to a rider's zones, are written to `food_zone_audit_logs` (action, zone, rider, admin, before/after of the changed fields).

## Cohorts — `system_settings` (reads also `delivery_management`)

A cohort is **two or more zones of one city** run together for delivery (Dec 2026, Cohort user stories). Any zones can be grouped: zones drawn on their own and small zones drawn inside another zone; no main zone is needed. Riders mapped to a cohort get orders from every zone in it and every small zone inside one of them, and **never** from another cohort's zones, however close. A rider with no cohort who was given any one of those zones also gets orders from **all** of the cohort's zones (19 Dec 2026): `riderCount` counts mapped riders, `zoneRiderCount` these. Each rider is asked about an order at most 3 times; when everyone has been, the order waits for an admin (`dispatch.awaitingAdmin`, the Assign Rider queue) to Resend or Assign. An order's cohort is its zone's, else that of the zone it is drawn inside. Screen: Admin → Cohorts (`/admin/food/cohorts`).

| Method | Path | Body / query | Returns |
|---|---|---|---|
| GET | `/cohorts` | `?cityId&search&status=active\|inactive` (search = name or code) | `{ city, totals: { total, active, inactive }, cohorts: [cohort] }` |
| GET | `/cohorts/zones` | `?cityId&cohortId?` | `{ city, zones: [{ id, name, color, isActive, coordinates, parentZoneId, parentZoneName, smallZoneCount, cohort: { id, code, name, isActive } \| null, selectable, reason }] }` — every zone of the city (small zones too, each after the zone it is inside) for the form and map |
| GET | `/cohorts/:id` | — | `{ cohort: { …cohort, ongoingOrders, riders: [{ id, name, phone, availabilityStatus, status, zoneId }] }, history: [{ action, before, after, riderId, zoneId, adminName, createdAt }] }` |
| POST | `/cohorts` | `{ cityId, name, zoneIds: [≥2], description?, isActive? }` | `{ cohort }` — "Cohort created successfully" |
| PATCH | `/cohorts/:id` | any of `{ name, description, zoneIds, isActive }` + `expectedUpdatedAt` | `{ cohort, changes: { renamed, zonesAdded, zonesRemoved, activated, deactivated }, ridersToReassign, ridersTold }` |
| DELETE | `/cohorts/:id` | — | `{ deleted: true, id, code, zonesReleased }` — "Cohort archived successfully" |

`cohort` = `{ id, code, name, description, cityId, cityName, isActive, status, zones: [{ id, name, isActive, color }], zoneIds, zoneCount, riderCount, createdAt, updatedAt }`.

Rules (all checked on the server; the quoted messages are what the admin sees):
- `code` is `CHT001`, `CHT002` … from a sequence: never reused, never changed by a rename.
- Name required, max 80, unique in its city among cohorts not deleted ("A cohort named … already exists in this city."). The same name may exist in another city.
- At least two zones ("A cohort must contain a minimum of two zones."). Each must be in the cohort's city, not deleted, and switched on when newly added. A zone is in **one cohort at most** ("East Zone is already assigned to North-East."); the database enforces this too, so two admins saving at once cannot both take a zone.
- `expectedUpdatedAt` (the cohort's `updatedAt` when the form opened): if someone saved since, 409 "Someone else saved this cohort at … Reload …" and nothing is written. A deleted cohort is 400 "Cohort is no longer available."
- Switching off (`isActive: false`): no order from its zones is offered automatically, admins are alerted per order ("Cohort … is switched off"), orders already given out carry on, and its riders get a notification. `ridersToReassign` says how many riders are still in it.
- Changing zones applies to the next offer; orders already given out keep going. Riders in the cohort get socket event `service_area_updated` and a push "Your delivery area changed".
- Delete archives the cohort (`deletedAt`) and frees its zones. Refused while riders are mapped to it ("N riders are in …. Move them …") or while orders given out under it are still under way. Past orders keep `cohortId`.
- A zone and the zones drawn inside it are never split across cohorts, and are not both picked ("… is inside …, which is already picked. Pick one of them." / "… has … inside it, which is in cohort …").
- A zone in a cohort cannot be deleted, moved to another city, or moved in or out of another zone until it is taken out of the cohort (Zone Setup's delete check lists it as `cohort`).
- Every change is in `food_zone_audit_logs` with `cohortId` (actions `cohort_created`, `cohort_renamed`, `cohort_zones_changed`, `cohort_updated`, `cohort_activated`, `cohort_deactivated`, `cohort_deleted`, `rider_cohort_changed`), the admin, and before/after.
- A sub-admin sees and changes only the cohorts of their own cities.

### Riders and cohorts

Add Deliveryman (multipart) and Edit (`PATCH` rider profile) take `cohortId` (`""` or `null` = none). The rider list returns `cohortId`.
- It must be a cohort of the rider's city, not deleted, and switched on (unless it is already theirs). Changing the rider's city without sending a cohort clears the old one.
- The rider's home zone must be in one of the cohort's main zones (or their small zones).
- Not while the rider has an order in progress (same message as for zones).
- Edit sends `expectedCohortId` (the cohort the form opened with); if another admin changed it since, 409 and nothing is saved.
- Riders cannot change their own cohort.

### Dispatch with cohorts

For every automatic offer, in the manual picker, and again when a rider accepts:
- The order's zone (the restaurant's) is looked up through its main zone. **In an active cohort:** only that cohort's riders (the picker's `zoneBlock` says why others are out: "In another cohort, not …", "Not in cohort …"). **In a switched-off cohort:** nobody automatically, and admins are alerted. **In no cohort:** not limited by cohorts.
- A rider with no cohort only gets orders from zones in no cohort, and a rider in a cohort only from their cohort's zones: never from a zone in no cohort or in another city, however close (picker: "In a cohort that does not include this zone"). While their cohort is switched off they get no automatic offers at all.
- Small zones and "riders from this zone only" still apply on top; a cohort rider counts as serving every main zone of their cohort.
- Manual assign lists only riders who can serve the order: the zone's own riders, its cohort's riders and riders inside the zone (an order with no zone: the city's). Another cohort's riders are never listed or accepted. A rider outside the zone may still be assigned with a reason (logged); an outside (non-Quick Spicy) rider gets no app request. A rider accepting an offer after their cohort changed is refused: "This order is no longer in your delivery area."
- The order stores `cohortId` the first time a rider is given it.

## Zone-restricted dispatch — `delivery_management`

| Method | Path | Body | Returns |
|---|---|---|---|
| GET | `/dispatch/settings` | — | `{ …, zones: [{ id, name, city, dispatchMode, effectiveMode, ridersFromZoneOnly }] }` |
| PATCH | `/dispatch/zones/:zoneId` | `{ ridersFromZoneOnly: true\|false }` and/or `{ dispatchMode: null\|"auto"\|"manual" }` | `{ zoneId, ridersFromZoneOnly?, dispatchMode?, effectiveMode? }` |

- Always: a rider who was given a zone (home zone or `serviceZoneIds`) is only offered orders from zones they serve, however close they are to another zone's restaurant. When none of the zone's riders is available nearby the order waits and admins are alerted.
- Off (the default), riders with **no zone set** may also take the zone's orders; the nearest free rider is asked first.
- On, auto dispatch only offers the zone's orders to riders who **serve** it: their home zone or `serviceZoneIds` include it (for a main zone, any of its small zones counts). Others are skipped as if busy. **Small zones are always on**, whatever this switch says; `ridersFromZoneOnly` is reported `true` for them, with `parentZoneId` / `parentZoneName`.
- In the manual picker (`GET /orders/:id/eligible-riders`) each rider has `servesZone`. Assigning a rider who doesn't serve a restricted zone needs `force: true` and a `reason`, like a rider outside the zone.
- A body with only `ridersFromZoneOnly` leaves the dispatch mode alone.

## Rider pay rules by zone

There is no separate pay-rule screen: rider pay already comes from the **per-zone fee settings** (`GET/PUT /fee-settings` with a zone). Each distance band in `deliveryFeeRanges` has `deliveryBoyBasePay` and `deliveryBoyPerKm`, plus `riderMinPayPerTrip` as a floor. A zone without its own settings uses the platform ones. Pay that depends on a cohort, or on how many orders a rider does (slabs), is set up as an incentive (next section).

## Rider incentives — `delivery_management`

Existing endpoints, now with targeting, daily/weekly runs, order slabs and auto-credit:

| Method | Path | Body / query | Returns |
|---|---|---|---|
| GET | `/delivery/earning-addons` | — | `{ earningAddons: [addon] }` |
| POST | `/delivery/earning-addons` | addon fields (below) | `{ earningAddon }` |
| PATCH | `/delivery/earning-addons/:id` | addon fields | `{ earningAddon }` |
| PATCH | `/delivery/earning-addons/:id/status` | `{ status: "active"\|"inactive" }` | `{ earningAddon }` |
| DELETE | `/delivery/earning-addons/:id` | — | |
| GET | `/delivery/earning-addon-history` | `?search=&from=&to=&page=&limit=` | `{ history: [{ …, periodKey, periodStart, periodEnd, tier, status }], pagination }` |
| POST | `/delivery/earning-addon-history/:id/credit` | `{ notes? }` | the grant |
| POST | `/delivery/earning-addon-history/:id/cancel` | `{ reason? }` | the grant |
| POST | `/delivery/earning-addon-completions/check` | `{ deliveryPartnerId: "all"\|id }` | `{ completionsFound, autoCredited }` |

Addon fields: `title, description, criteria ("orders"|"online_hours"), requiredOrders, requiredOnlineHours (or requiredOnlineMinutes), earningAmount, startDate, endDate, maxRedemptions`, and new:

- `zoneIds: []`: only riders who serve one of these zones (home zone or cohort zones), and only orders **from** these zones count. Empty means everyone and every order.
- `cohortIds: []`: only riders in one of these cohorts. If both are set, both must hold.
- `recurrence: "none" | "daily" | "weekly"`: `none` counts over the whole offer and pays once. `daily` / `weekly` restart the count every IST day / Monday–Sunday IST week inside the offer dates, and pay once per period.
- `tiers: [{ requiredOrders, earningAmount }]`: order slabs (orders criteria only). Each slab reached pays its own amount, once per period. `[{4, 80}, {8, 200}]` pays ₹80 at 4 orders and another ₹200 at 8. With slabs, `requiredOrders` / `earningAmount` are not used.
- `autoCredit: true`: credit the rider's wallet as soon as a target is met, instead of waiting in the history for an admin to credit it.

Targets are checked after every delivery and by an hourly sweep, which also picks up online-hours targets and auto-credits. A grant an admin cancelled is not re-created by these automatic checks; the manual check above can re-grant it.

## Weekly payout statements — `transaction_management`

One statement per rider or restaurant per Monday–Sunday IST week, built from the same ledger figures as the balance sheet (captured orders not yet settled).

| Method | Path | Body / query | Returns |
|---|---|---|---|
| POST | `/withdrawals/payout-statements/generate` | `{ entityType?: "rider"\|"restaurant"\|"all", weekStart?: "YYYY-MM-DD" }` (default: last complete week) | `{ weekStart, weekEnd, created, refreshed, removed, frozen }` |
| GET | `/withdrawals/payout-statements` | `?entityType=&entityId=&status=draft\|approved\|paid\|void&weekStart=&page=&limit=` | `{ statements: [statement], pagination }` |
| GET | `/withdrawals/payout-statements/:id` | — | statement with `lines` |
| GET | `/withdrawals/payout-statements/:id/pdf` | `?inline=1` to view in the browser | the PDF |
| PATCH | `/withdrawals/payout-statements/:id/adjustment` | `{ amount, note }` (signed; note required unless 0) | statement |
| POST | `/withdrawals/payout-statements/:id/approve` | — | statement |
| POST | `/withdrawals/payout-statements/:id/mark-paid` | `{ payoutRef?, notes? }` | statement |
| POST | `/withdrawals/payout-statements/:id/void` | `{ reason? }` | statement |

Statement: `{ id, entityType, entityId, name, phone, weekKey, periodStart, periodEnd, orders, grossSales, commission, earnings, incentives, cashCollected, cashDeposited, cashInHand, adjustments, adjustmentNote, net, status, approvedAt, paidAt, payoutRef, notes, settlementId, lineCount, lines? }`.

- Riders: `earnings` = the rider's share of the week's orders (tips included), `incentives` = incentives and bonuses, `net = earnings + incentives − cashInHand + adjustments`. A negative `net` means the rider holds more customer cash than they earned and owes the difference.
- Restaurants: `grossSales` = item sales, `earnings` = restaurant share after commission, `net = earnings + adjustments`.
- **draft**: made by generate (also every 6 hours for last week) and refreshed each time; adjustments survive a refresh. **approved**: figures frozen, and the rider / restaurant can now see it. **paid**: records a payment you made by bank or UPI. It settles that week's orders through the balance sheet and notifies the rider / restaurant. It does **not** send money. **void**: dropped; a later generate makes a fresh draft.
- Only an approved statement can be marked paid, and only once.

## Rider document verification — `delivery_management`

| Method | Path | Body | Returns |
|---|---|---|---|
| GET | `/delivery/:id/documents` | — | `{ riderId, name, riderStatus, documents: [doc], summary }` |
| PATCH | `/delivery/:id/documents/:key` | `{ status: "approved"\|"rejected"\|"pending", reason?, expiresAt? }` | same as GET |

- `key`: `profilePhoto`, `aadharPhoto`, `panPhoto`, `drivingLicensePhoto`, or the key of a registration field of type document.
- doc: `{ key, label, custom, required, url, number, status, reason, expiresAt, reviewedAt, canReupload }`, where status is `missing | pending | approved | rejected | expired`.
- Rejecting needs a `reason`; the rider gets a push asking them to upload again. `expiresAt` (e.g. licence validity) turns an approved document into `expired` after that date.
- When the rider uploads a new file, the document goes back to `pending` on its own.
- `summary`: `{ approved, pending, rejected, expired, missing, allVerified }`. It sits beside the rider's overall approve/reject and doesn't change it.

## Telugu translations — `food_management`

| Method | Path | Body / query | Returns |
|---|---|---|---|
| GET | `/translations` | `?entity=item\|category\|vertical&missing=true&search=&restaurantId=&page=&limit=` | `{ entity, items: [{ id, name, nameTe, description?, descriptionTe? }], total, page, limit }` |
| PATCH | `/translations/:entity/:id` | `{ nameTe?, descriptionTe? }` | `{ item }` |
| PUT | `/translations` | `{ translations: [{ entity, id, nameTe?, descriptionTe? }] }` (max 500) | `{ updated }` |

- `missing=true` lists what still needs translating (for dishes: the name, or a description that exists but has no Telugu).
- Only dishes (`item`) have descriptions.
- The bulk call is all-or-nothing: one bad row and nothing is saved.
- An empty Telugu text means "use the English", so clearing a translation is sending `""`.

## Settings pages, reports and tools (built out 2026-11-18)

| Method | Path | Body / query | Returns | Permission |
|---|---|---|---|---|
| GET | `/platform-settings/:key` | — | `{ key, value, updatedAt }` (secrets masked `••••1234`) | `system_settings` |
| PUT | `/platform-settings/:key` | `{ value: {...} }` | same | `system_settings` |
| GET | `/reports/coupon-orders` | `?from=&to=&couponCode=&page=&limit=` | `{ coupons: [...], orders: [...], pagination }` | `report_management` |
| GET | `/reports/customer-rewards` | `?from=&to=&search=&page=` | `{ rows: [{ name, phone, cashback, referral, topupBonus, adminCredit, total }], totals, pagination }` | `report_management` |
| POST | `/customers/:id/wallet/credit` | `{ amount, reason, requestId }` | `{ transactionId, amount, balance }` | `customer_management` edit |
| GET | `/customers/wallet-credits` | `?page=&limit=` | `{ credits: [...], pagination }` | `customer_management` |
| POST | `/restaurants/bulk-import` | `{ rows: [{ restaurantName, ownerName, ownerPhone, zone, ownerEmail?, city?, area?, address?, pincode?, latitude?, longitude?, cuisines? }] }` (max 500) | `{ created, failed, results: [{ line, ok, id?, reason? }] }` | `restaurant_management` create |
| GET | `/files` | `?folder=` | `{ folder, folders: [...], files: [{ path, name, size, url, modifiedAt }] }` | `system_settings` |
| GET | `/withdrawals/balance-sheet/history` | now also `?from=&to=`; rows carry `name`, `phone` | | `transaction_management` |

Setting keys: `app_web, firebase, analytics, ai, react_site, join_us, login_setup, email_templates, theme, react_registration, offline_payment, notification_channels, addon_activation, third_party, withdraw_methods, wallet_bonus, landing_admin, landing_react`. Any field named like a key, token, secret, password or credential is masked on read; sending the masked value back keeps the stored one.

- Admin wallet credits are capped at ₹50,000 each, need a reason, and a repeated `requestId` credits once.
- `wallet_bonus` = `{ enabled, rules: [{ title, minAmount, bonusType: flat|percentage, value, maxBonus, startDate, endDate, isActive }] }`. The best matching rule is credited once per confirmed wallet top-up.
- Bulk-imported restaurants are `pending` with no documents; the owner finishes onboarding after OTP login.

## Order bill, running late, change to wallet, company UPI (2026-11-20)
All under `/food/admin`.

| Method | Path | Section | Body / query → data |
|---|---|---|---|
| GET | `/orders/:orderId/invoice` | order_management | the customer's bill JSON (same as `GET /food/orders/:id/invoice`) |
| GET | `/orders/:orderId/invoice.html` | order_management | printable bill (₹, GST, platform fee, full address) |
| POST | `/orders/:orderId/running-late` | order_management | `{ reason: traffic\|rain\|restaurant_delay\|other, extraMinutes: 1–120, note? }` → `{ etaMinutes, estimatedDeliveryAt, delay, message }`; pushes the customer |
| GET | `/change-credits` | transaction_management | `status=pending\|approved\|rejected`, `fromDate`, `toDate`, `deliveryPartnerId`, `page`, `limit` → `{ items: [{ id, orderId, orderDisplayId, orderTotal, orderStatus, rider, customer, amount, cashCollected, orderCashDue, overpaid, riderNote, status, rejectReason, reviewedAt, walletTxnId, createdAt }], pagination }` |
| GET | `/change-credits/summary` | transaction_management | `date=YYYY-MM-DD` (IST, default today) → `{ requested: { pending, approved, rejected }, approvedToday, rejectedToday, pendingTotal: { count, amount, oldestAt }, approvedByRider: [...] }` |
| POST | `/change-credits/:id/approve` | transaction_management (edit) | credits the customer's wallet (`recordTransaction`, category `adjustment`, idempotent per request) and pushes them; the amount is added to the rider's cash in hand |
| POST | `/change-credits/:id/reject` | transaction_management (edit) | `{ reason }` (required, shown to the rider) |
| GET / PUT | `/company-collection-settings` | system_settings | `{ useCompanyUpiQr, upiId, payeeName, bank: { accountHolderName, accountNumber, ifsc, bankName } }`. Read returns the account number masked (`••••1234`) plus `razorpayConfigured` and `activeMode` (`company_upi \| razorpay \| none`); sending the mask or an empty number keeps the stored one (`bank.clearAccountNumber: true` removes it) |
| GET | `/upi-collections` | transaction_management | `status=awaiting_payment\|rider_confirmed\|reconciled\|mismatch\|abandoned` → `{ items, summary: { <status>: { count, amount } }, pagination }` |
| POST | `/upi-collections/:orderId/reconcile` | transaction_management (edit) | `{ outcome: reconciled\|mismatch, note }` (note required for mismatch) |

**Change-to-wallet accounting.** The rider keeps the customer's whole note (e.g. ₹500 on a ₹380 order) and the ₹120 change goes to the customer's wallet. On approval the ₹120 is added to the rider's cash in hand everywhere it is computed (rider wallet `cashInHand` + `changeKeptForCustomers`, admin rider list, balance sheet / payout statements on unsettled cash orders), so their deposit covers it. Pending or rejected requests change nothing.

**Company UPI.** Orders collected this way carry `payment.qr.provider = "company_upi"` and `payment.qr.needsReconciliation` (true until reconciled). The online payments report labels them `Company UPI` with status `Rider confirmed – reconcile` / `UPI mismatch`, and `companyUpi` / `needsReconciliation` flags per row; the admin orders list shows "Company UPI (verify)". Admin page: Transactions → Change to Wallet & UPI (`/admin/food/change-to-wallet`). Settings: 3rd Party page, "Company UPI collection".

**Late-order watchdog.** The scheduler (`run-scheduled-jobs.js`, every 5 min) sends a one-time "Sorry, your order is delayed" push for live, unscheduled orders more than 10 min past `promisedDeliveryAt` (the first ETA, or the time last announced in a running-late update). `order.delay.autoNotice` turns true.

## Online payment per zone (2026-11-21) — `system_settings`
All under `/food/admin`. Same screen and endpoints as the per-zone COD settings (Settings → COD & User Payments).

| Method | Path | Body / query → data |
|---|---|---|
| GET | `/cod-settings` | → `{ platformCodEnabled, platformOnlinePaymentEnabled: true, zones: [{ id, name, city, codEnabled, codMinDeliveredOrders, onlinePaymentEnabled, effective: { newCustomer, returningCustomer }, effectiveOnlinePayment: { allowed, reason, bothOff } }] }` |
| PATCH | `/zones/:id/cod` | any of `{ codEnabled: true\|false\|null, codMinDeliveredOrders: int ≥ 0, onlinePaymentEnabled: true\|false\|null }` → `{ zone: <same row shape> }`. 400 on a bad value or an empty body. |

- `onlinePaymentEnabled`: `null` = platform default, which is **on** (there is no platform-wide online switch); `false` turns Razorpay checkout off for orders from restaurants in that zone; `true` pins it on. An absent key leaves it unchanged.
- "Online payment" means the customer's Razorpay checkout for a new order, including the online part of a wallet + online split. Not affected: wallet-only orders, wallet top-ups (not zone-bound), the rider's COD collection QR (`collect/qr`, Razorpay link or company UPI), and verifying / webhooks for payments already started.
- Both COD and online off is allowed but `effectiveOnlinePayment.bothOff` is `true` and the screen shows a warning: customers there can only pay with a wallet that covers the whole order, and checkout tells everyone else no method is available.
- `PATCH /cod-settings` (the platform COD switch) is unchanged.
