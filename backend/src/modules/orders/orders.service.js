const { pool, withTransaction } = require('../../db/pool');
const { AppError } = require('../../lib/errors');
const logger = require('../../lib/logger');
const { trackingBus } = require('../../lib/events');
const { dispatchOrder } = require('../dispatch/dispatch.service');

async function fetchOrder(client, id) {
  const { rows } = await client.query(
    `SELECT o.*,
            COALESCE((
              SELECT json_agg(json_build_object(
                'id', oi.id, 'menu_item_id', oi.menu_item_id, 'name', oi.name,
                'unit_price', oi.unit_price, 'quantity', oi.quantity
              ) ORDER BY oi.id)
              FROM order_items oi WHERE oi.order_id = o.id
            ), '[]'::json) AS items,
            COALESCE((
              SELECT json_agg(json_build_object(
                'id', oe.id, 'type', oe.type, 'from_status', oe.from_status,
                'to_status', oe.to_status, 'actor_id', oe.actor_id, 'data', oe.data,
                'created_at', oe.created_at
              ) ORDER BY oe.id)
              FROM order_events oe WHERE oe.order_id = o.id
            ), '[]'::json) AS events
       FROM orders o
       WHERE o.id = $1`,
    [id],
  );
  if (!rows[0]) throw new AppError(404, 'NOT_FOUND', 'Order not found');
  return rows[0];
}

async function createOrder(customerId, key, requestHash, body) {
  try {
    return await withTransaction(async (client) => {
      const existing = (await client.query(
        'SELECT key, request_hash, order_id FROM idempotency_keys WHERE user_id = $1 AND key = $2',
        [customerId, key],
      )).rows[0];
      if (existing) {
        if (existing.request_hash !== requestHash) {
          throw new AppError(409, 'IDEMPOTENCY_KEY_REUSED', 'Idempotency key was used with a different request');
        }
        if (!existing.order_id) throw new AppError(409, 'IDEMPOTENCY_IN_PROGRESS', 'Idempotency key is still in use');
        return { replayed: true, order: await fetchOrder(client, existing.order_id) };
      }

      await client.query(
        'INSERT INTO idempotency_keys (user_id, key, request_hash) VALUES ($1, $2, $3)',
        [customerId, key, requestHash],
      );

      const restaurant = (await client.query(
        'SELECT user_id FROM restaurants WHERE user_id = $1',
        [body.restaurant_id],
      )).rows[0];
      if (!restaurant) throw new AppError(404, 'NOT_FOUND', 'Restaurant not found');

      const menuIds = [...new Set(body.items.map((item) => item.menu_item_id))];
      const menu = await client.query(
        `SELECT id, name, price FROM menu_items
         WHERE restaurant_id = $1 AND is_available = true AND id = ANY($2::uuid[])`,
        [body.restaurant_id, menuIds],
      );
      if (menu.rows.length !== menuIds.length) {
        throw new AppError(400, 'INVALID_ITEMS', 'One or more menu items are unavailable');
      }
      const menuById = new Map(menu.rows.map((item) => [item.id, item]));
      let total = 0;
      for (const item of body.items) total += Number(menuById.get(item.menu_item_id).price) * item.quantity;

      const orderResult = await client.query(
        `INSERT INTO orders (customer_id, restaurant_id, status, payment_status, total, delivery_lat, delivery_lng)
         VALUES ($1, $2, 'PLACED', 'PENDING', $3, $4, $5) RETURNING id`,
        [customerId, body.restaurant_id, total.toFixed(2), body.delivery_lat, body.delivery_lng],
      );
      const orderId = orderResult.rows[0].id;
      for (const item of body.items) {
        const menuItem = menuById.get(item.menu_item_id);
        await client.query(
          `INSERT INTO order_items (order_id, menu_item_id, name, unit_price, quantity)
           VALUES ($1, $2, $3, $4, $5)`,
          [orderId, item.menu_item_id, menuItem.name, menuItem.price, item.quantity],
        );
      }
      await client.query(
        `INSERT INTO order_events (order_id, type, from_status, to_status, actor_id)
         VALUES ($1, 'CREATED', NULL, 'PLACED', $2)`,
        [orderId, customerId],
      );
      await client.query(
        'UPDATE idempotency_keys SET order_id = $1 WHERE user_id = $2 AND key = $3',
        [orderId, customerId, key],
      );
      return { replayed: false, order: await fetchOrder(client, orderId) };
    });
  } catch (err) {
    if (err.code === '23505') {
      const existing = (await pool.query(
        'SELECT request_hash, order_id FROM idempotency_keys WHERE user_id = $1 AND key = $2',
        [customerId, key],
      )).rows[0];
      if (existing?.request_hash !== requestHash) {
        throw new AppError(409, 'IDEMPOTENCY_KEY_REUSED', 'Idempotency key was used with a different request');
      }
      if (existing?.order_id) return { replayed: true, order: await fetchOrder(pool, existing.order_id) };
    }
    throw err;
  }
}

const OWNER_COLUMN = { customer: 'customer_id', restaurant: 'restaurant_id', rider: 'rider_id' };

/** Newest orders visible to the caller: their own, or every order for an admin. */
async function listOrders(actor, { status = null, limit = 20, offset = 0 } = {}) {
  const column = OWNER_COLUMN[actor.role];
  if (!column && actor.role !== 'admin') throw new AppError(403, 'FORBIDDEN', 'Role cannot view orders');
  const params = [status, limit, offset];
  if (column) params.push(actor.id);
  const { rows } = await pool.query(
    `SELECT id, customer_id, restaurant_id, rider_id, status, payment_status, total, created_at, updated_at
       FROM orders
      WHERE ($1::order_status IS NULL OR status = $1::order_status)
        ${column ? `AND ${column} = $4` : ''}
      ORDER BY created_at DESC, id
      LIMIT $2 OFFSET $3`,
    params,
  );
  return rows;
}

async function getOrder(id, actor) {
  const order = await fetchOrder(pool, id);
  if (actor.role === 'customer' && order.customer_id !== actor.id) throw new AppError(403, 'FORBIDDEN', 'Cannot view another customer\'s order');
  if (actor.role === 'restaurant' && order.restaurant_id !== actor.id) throw new AppError(403, 'FORBIDDEN', 'Cannot view another restaurant\'s order');
  if (actor.role === 'rider' && order.rider_id !== actor.id) throw new AppError(403, 'FORBIDDEN', 'Cannot view another rider\'s order');
  if (!['customer', 'restaurant', 'rider', 'admin'].includes(actor.role)) throw new AppError(403, 'FORBIDDEN', 'Role cannot view orders');
  return order;
}

function allowedTransition(role, current, target, order, actorId) {
  if (role === 'admin') {
    if (target === 'CANCELLED') return ['PLACED', 'ACCEPTED', 'READY'].includes(current);
    if (current === 'PLACED' && target === 'ACCEPTED') return true;
    if (current === 'ACCEPTED' && target === 'READY') return true;
    if (current === 'READY' && target === 'PICKED_UP') return Boolean(order.rider_id);
    if (current === 'PICKED_UP' && target === 'DELIVERED') return true;
  }
  if (role === 'customer') return target === 'CANCELLED' && current === 'PLACED';
  if (role === 'restaurant') {
    if (order.restaurant_id !== actorId) return false;
    if (target === 'CANCELLED') return ['PLACED', 'ACCEPTED'].includes(current);
    if (current === 'PLACED' && target === 'ACCEPTED') return true;
    if (current === 'ACCEPTED' && target === 'READY') return true;
  }
  if (role === 'rider') {
    if (order.rider_id !== actorId) return false;
    if (current === 'READY' && target === 'PICKED_UP') return true;
    if (current === 'PICKED_UP' && target === 'DELIVERED') return true;
  }
  return false;
}

async function transitionOrder(id, actor, target) {
  let previousStatus;
  let shouldDispatch = false;
  let refundDue = false;

  const updatedOrder = await withTransaction(async (client) => {
    const order = (await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!order) throw new AppError(404, 'NOT_FOUND', 'Order not found');
    if (actor.role === 'customer' && order.customer_id !== actor.id) throw new AppError(403, 'FORBIDDEN', 'Cannot modify another customer\'s order');
    if (actor.role === 'restaurant' && order.restaurant_id !== actor.id) throw new AppError(403, 'FORBIDDEN', 'Cannot modify another restaurant\'s order');
    if (actor.role === 'rider' && order.rider_id !== actor.id) throw new AppError(403, 'FORBIDDEN', 'Cannot modify an order assigned to another rider');

    if (!allowedTransition(actor.role, order.status, target, order, actor.id)) {
      throw new AppError(409, 'INVALID_STATE_TRANSITION', `Cannot transition order from ${order.status} to ${target}`);
    }
    if (target === 'ACCEPTED' && order.payment_status !== 'PAID') {
      throw new AppError(409, 'PAYMENT_REQUIRED', 'Order cannot be accepted before successful payment');
    }

    previousStatus = order.status;
    shouldDispatch = target === 'READY' && !order.rider_id;

    refundDue = target === 'CANCELLED' && order.payment_status === 'PAID';
    await client.query(
      `UPDATE orders
          SET status = $1,
              payment_status = CASE WHEN $3 THEN 'REFUND_PENDING'::payment_status ELSE payment_status END,
              updated_at = now()
        WHERE id = $2`,
      [target, id, refundDue],
    );
    await client.query(
      `INSERT INTO order_events (order_id, type, from_status, to_status, actor_id)
       VALUES ($1, $2, $3, $4, $5)`,
      [id, target === 'CANCELLED' ? 'CANCELLED' : 'STATUS_CHANGED', order.status, target, actor.id],
    );

    if (target === 'CANCELLED') {
      await client.query(
        `UPDATE offers
            SET status = 'CANCELLED', responded_at = now()
          WHERE order_id = $1 AND status = 'PENDING'`,
        [id],
      );
    }
    if ((target === 'DELIVERED' || target === 'CANCELLED') && order.rider_id) {
      await client.query(
        `UPDATE riders
            SET active_count = GREATEST(active_count - 1, 0)
          WHERE user_id = $1`,
        [order.rider_id],
      );
    }

    return fetchOrder(client, id);
  });

  trackingBus.emitOrderEvent(id, 'order_status', {
    order_id: id,
    from_status: previousStatus,
    to_status: target,
    status: target,
    rider_id: updatedOrder.rider_id,
    updated_at: updatedOrder.updated_at,
  });

  if (refundDue) {
    trackingBus.emitOrderEvent(id, 'payment_status', {
      order_id: id,
      payment_status: 'REFUND_PENDING',
      order_status: target,
    });
  }

  if (shouldDispatch) {
    try {
      await dispatchOrder(id);
      return fetchOrder(pool, id);
    } catch (err) {
      logger.error({ err, orderId: id }, 'Automatic dispatch failed after order became READY');
    }
  }

  return updatedOrder;
}

module.exports = { createOrder, listOrders, getOrder, transitionOrder, fetchOrder };
