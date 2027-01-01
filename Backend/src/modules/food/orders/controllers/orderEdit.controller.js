import { editOrderItems, getOrderEditOptions, previewOrderEdit, requireOrderRef } from '../services/orderEdit.service.js';

const ok = (res, data, message = 'OK') => res.status(200).json({ success: true, message, data });
const wrap = (fn) => (req, res, next) => fn(req, res).catch(next);

export const options = wrap(async (req, res) => ok(res, await getOrderEditOptions(requireOrderRef(req.params.orderId))));
export const preview = wrap(async (req, res) => ok(res, await previewOrderEdit(requireOrderRef(req.params.orderId), req.body || {})));
export const save = wrap(async (req, res) =>
    ok(res, await editOrderItems(requireOrderRef(req.params.orderId), req.body || {}, req.user?.userId), 'Order updated'));
