/**
 * Close any shift left open for this rider.
 *
 * Normally there is exactly one, but a rider whose app was killed mid-shift
 * leaves a row with no wentOfflineAt, and the next go-online would otherwise
 * open a second. durationMinutes is written here so duty-hour reporting is a
 * sum over a column rather than a scan computing timestamp differences.
 *
 * `bySystem` marks shifts nobody actually ended, so those hours can be told
 * apart from real ones instead of quietly inflating a rider's total.
 */
export const closeOpenSessions = async (tx, partnerId, { bySystem = false, lat = null, lng = null, at = null } = {}) => {
    const open = await tx.foodDeliveryPartnerSession.findMany({
        where: { deliveryPartnerId: partnerId, wentOfflineAt: null },
        select: { id: true, wentOnlineAt: true },
    });
    if (open.length === 0) return 0;

    const now = at || new Date();
    await Promise.all(
        open.map((session) =>
            tx.foodDeliveryPartnerSession.update({
                where: { id: session.id },
                data: {
                    wentOfflineAt: now,
                    offlineLat: lat,
                    offlineLng: lng,
                    durationMinutes: Math.max(
                        0,
                        Math.round((now.getTime() - new Date(session.wentOnlineAt).getTime()) / 60000),
                    ),
                    closedBySystem: bySystem,
                },
            }),
        ),
    );
    return open.length;
};
