const { pool } = require('../../db/pool');
const { AppError } = require('../../lib/errors');
const { estimateEta } = require('../../lib/geo');
const { getRiderLocation } = require('../riders/riders.service');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertOrderAccess(order, actor) {
  if (actor.role === 'admin') return;
  if (actor.role === 'customer' && order.customer_id === actor.id) return;
  if (actor.role === 'restaurant' && order.restaurant_id === actor.id) return;
  if (actor.role === 'rider' && order.rider_id === actor.id) return;
  throw new AppError(403, 'FORBIDDEN', 'You are not authorized to access this order');
}

async function loadAuthorizedOrder(orderId, actor) {
  if (!orderId || !UUID_RE.test(orderId)) {
    return { notFound: true, reason: 'INVALID_ORDER_ID' };
  }
  const { rows } = await pool.query(
    `SELECT o.id, o.customer_id, o.restaurant_id, o.rider_id, o.status,
            o.payment_status, o.total, o.delivery_lat, o.delivery_lng,
            o.created_at, o.updated_at,
            r.lat AS restaurant_lat, r.lng AS restaurant_lng,
            ru.name AS restaurant_name
       FROM orders o
       JOIN restaurants r ON r.user_id = o.restaurant_id
       JOIN users ru ON ru.id = o.restaurant_id
      WHERE o.id = $1`,
    [orderId],
  );
  const order = rows[0];
  if (!order) return { notFound: true, reason: 'ORDER_NOT_FOUND' };
  assertOrderAccess(order, actor);
  return { order };
}

function explainOrderState(order) {
  const { status, payment_status: paymentStatus, rider_id: riderId } = order;
  if (status === 'PLACED' && paymentStatus === 'PENDING') {
    return {
      status,
      payment_status: paymentStatus,
      explanation: 'Your order has been placed and is waiting for payment confirmation before the restaurant can accept it.',
      next_step: 'Complete payment so the restaurant can start preparing your order.',
    };
  }
  if (status === 'PLACED' && paymentStatus === 'FAILED') {
    return {
      status,
      payment_status: paymentStatus,
      explanation: 'Your order has been placed, but the payment attempt failed. The restaurant cannot accept it until payment succeeds.',
      next_step: 'Retry payment for this order or cancel it.',
    };
  }
  if (status === 'PLACED' && paymentStatus === 'PAID') {
    return {
      status,
      payment_status: paymentStatus,
      explanation: 'Your payment is confirmed and your order is waiting for the restaurant to accept it.',
      next_step: 'The restaurant will review and accept your order shortly.',
    };
  }
  if (status === 'ACCEPTED') {
    return {
      status,
      payment_status: paymentStatus,
      explanation: 'The restaurant has accepted your order and is preparing your food.',
      next_step: 'Once ready, a nearby rider will be dispatched automatically.',
    };
  }
  if (status === 'READY' && !riderId) {
    return {
      status,
      payment_status: paymentStatus,
      explanation: 'Your order is ready at the restaurant and we are finding an available nearby rider.',
      next_step: 'A rider offer is active or awaiting availability.',
    };
  }
  if (status === 'READY' && riderId) {
    return {
      status,
      payment_status: paymentStatus,
      explanation: 'Your order is ready and a rider has been assigned to pick it up.',
      next_step: 'The rider is heading to the restaurant to collect your order.',
    };
  }
  if (status === 'PICKED_UP') {
    return {
      status,
      payment_status: paymentStatus,
      explanation: 'Your rider has picked up your order and is on the way to your delivery location.',
      next_step: 'Follow live updates on your order tracking stream until delivery.',
    };
  }
  if (status === 'DELIVERED') {
    return {
      status,
      payment_status: paymentStatus,
      explanation: 'Your order has been delivered.',
      next_step: 'No further action is required.',
    };
  }
  if (status === 'CANCELLED') {
    const refundNote = paymentStatus === 'REFUND_PENDING'
      ? ' A refund is currently pending.'
      : (paymentStatus === 'PAID' ? ' Please contact support regarding refund status.' : '');
    return {
      status,
      payment_status: paymentStatus,
      explanation: `This order has been cancelled.${refundNote}`,
      next_step: paymentStatus === 'REFUND_PENDING' ? 'Wait for your refund to finish processing.' : 'You can place a new order anytime.',
    };
  }
  return {
    status,
    payment_status: paymentStatus,
    explanation: `Current order status is ${status} with payment status ${paymentStatus}.`,
    next_step: 'Check back for further updates.',
  };
}

/** Name what an order is currently waiting on, using only stored data (no lateness thresholds). */
async function classifyDelay(order) {
  const reason = (code, detail) => ({ code, detail });
  const { status, payment_status: payment, rider_id: riderId } = order;

  if (status === 'DELIVERED' || status === 'CANCELLED') {
    return reason('NOT_APPLICABLE', `The order is ${status}, so nothing is delaying it.`);
  }
  if (status === 'PLACED') {
    if (payment === 'PENDING') return reason('AWAITING_PAYMENT', 'Payment has not been confirmed yet.');
    if (payment === 'FAILED') return reason('PAYMENT_FAILED', 'The last payment attempt failed.');
    return reason('AWAITING_RESTAURANT_ACCEPTANCE', 'The restaurant has not accepted the order yet.');
  }
  if (status === 'ACCEPTED') return reason('FOOD_PREPARING', 'The restaurant has not marked the food ready yet.');
  if (!riderId) {
    const { rowCount } = await pool.query(
      "SELECT 1 FROM offers WHERE order_id = $1 AND status = 'PENDING' AND expires_at > now()",
      [order.id],
    );
    return rowCount
      ? reason('AWAITING_RIDER_RESPONSE', 'A rider has been offered the order and has not responded yet.')
      : reason('NO_RIDER_AVAILABLE', 'No eligible rider is available nearby right now.');
  }
  const { is_online: online } = await getRiderLocation(riderId);
  if (!online) return reason('RIDER_SIGNAL_LOST', 'The assigned rider has not sent a recent location update.');
  return status === 'READY'
    ? reason('RIDER_EN_ROUTE_TO_RESTAURANT', 'The assigned rider has not picked up the order yet.')
    : reason('RIDER_EN_ROUTE_TO_CUSTOMER', 'The order is on its way to the delivery address.');
}

async function listCustomerRecentOrders(actor, limit = 5) {
  let query;
  if (actor.role === 'customer') {
    query = `SELECT id, status, payment_status, total, created_at, updated_at
               FROM orders WHERE customer_id = $1 ORDER BY created_at DESC LIMIT $2`;
  } else if (actor.role === 'restaurant') {
    query = `SELECT id, status, payment_status, total, created_at, updated_at
               FROM orders WHERE restaurant_id = $1 ORDER BY created_at DESC LIMIT $2`;
  } else if (actor.role === 'rider') {
    query = `SELECT id, status, payment_status, total, created_at, updated_at
               FROM orders WHERE rider_id = $1 ORDER BY created_at DESC LIMIT $2`;
  } else {
    const { rows } = await pool.query(
      'SELECT id, status, payment_status, total, created_at, updated_at FROM orders ORDER BY created_at DESC LIMIT $1',
      [limit],
    );
    return rows;
  }
  const { rows } = await pool.query(query, [actor.id, limit]);
  return rows;
}

const TOOL_DEFINITIONS = [
  {
    name: 'get_order_status',
    description: 'Fetch the current status, total, timestamps and ordered items for an authorized order.',
    parameters: {
      type: 'object',
      properties: { order_id: { type: 'string', description: 'UUID of the order' } },
      required: ['order_id'],
    },
  },
  {
    name: 'get_delivery_info',
    description: 'Fetch delivery coordinates, restaurant information and recent delivery milestone events for an authorized order.',
    parameters: {
      type: 'object',
      properties: { order_id: { type: 'string', description: 'UUID of the order' } },
      required: ['order_id'],
    },
  },
  {
    name: 'get_rider_info',
    description: 'Fetch authorized assigned rider status and latest GPS location for an order, if a rider is assigned.',
    parameters: {
      type: 'object',
      properties: { order_id: { type: 'string', description: 'UUID of the order' } },
      required: ['order_id'],
    },
  },
  {
    name: 'get_payment_status',
    description: 'Fetch the payment status, order total and sanitized payment event summaries for an authorized order.',
    parameters: {
      type: 'object',
      properties: { order_id: { type: 'string', description: 'UUID of the order' } },
      required: ['order_id'],
    },
  },
  {
    name: 'explain_order_status',
    description: 'Explain what the current order and payment status mean, classify what is delaying the order, and give the next expected step.',
    parameters: {
      type: 'object',
      properties: { order_id: { type: 'string', description: 'UUID of the order' } },
      required: ['order_id'],
    },
  },
];

async function executeTool(name, args, actor) {
  const orderId = args?.order_id;
  const loaded = await loadAuthorizedOrder(orderId, actor);
  if (loaded.notFound) {
    return { found: false, error: 'Order not found' };
  }
  const { order } = loaded;

  switch (name) {
    case 'get_order_status': {
      const items = (await pool.query(
        'SELECT name, unit_price, quantity FROM order_items WHERE order_id = $1 ORDER BY id',
        [order.id],
      )).rows;
      return {
        found: true,
        order_id: order.id,
        status: order.status,
        payment_status: order.payment_status,
        total: Number(order.total),
        rider_assigned: Boolean(order.rider_id),
        items: items.map((i) => ({ name: i.name, unit_price: Number(i.unit_price), quantity: i.quantity })),
        created_at: order.created_at,
        updated_at: order.updated_at,
      };
    }

    case 'get_delivery_info': {
      const events = (await pool.query(
        `SELECT type, from_status, to_status, created_at
           FROM order_events
          WHERE order_id = $1
          ORDER BY id DESC
          LIMIT 10`,
        [order.id],
      )).rows;
      let eta = null;
      if (!['DELIVERED', 'CANCELLED'].includes(order.status)) {
        let origin = { lat: order.restaurant_lat, lng: order.restaurant_lng };
        let destination = { lat: order.delivery_lat, lng: order.delivery_lng };
        if (order.rider_id) {
          try {
            const loc = await getRiderLocation(order.rider_id);
            if (loc.lat !== null && loc.lng !== null) {
              origin = { lat: loc.lat, lng: loc.lng };
              if (order.status === 'READY') {
                destination = { lat: order.restaurant_lat, lng: order.restaurant_lng };
              }
            }
          } catch {
            // Fall back to restaurant-to-delivery coordinates when cache is unavailable.
          }
        }
        eta = estimateEta({ origin, destination });
      }
      return {
        found: true,
        order_id: order.id,
        status: order.status,
        restaurant_name: order.restaurant_name,
        restaurant_location: { lat: order.restaurant_lat, lng: order.restaurant_lng },
        delivery_location: { lat: order.delivery_lat, lng: order.delivery_lng },
        rider_assigned: Boolean(order.rider_id),
        eta,
        recent_events: events,
      };
    }

    case 'get_rider_info': {
      if (!order.rider_id) {
        return { found: true, order_id: order.id, assigned: false, message: 'No rider is currently assigned to this order.' };
      }
      if (['DELIVERED', 'CANCELLED'].includes(order.status)) {
        const { rows } = await pool.query('SELECT name FROM users WHERE id = $1', [order.rider_id]);
        return {
          found: true,
          order_id: order.id,
          assigned: true,
          rider: { id: order.rider_id, name: rows[0]?.name || 'Assigned Rider' },
          message: 'Live rider details are not shared for finished orders.',
        };
      }
      const riderRow = (await pool.query(
        `SELECT u.name, r.is_online, r.last_ping_at
           FROM riders r
           JOIN users u ON u.id = r.user_id
          WHERE r.user_id = $1`,
        [order.rider_id],
      )).rows[0];
      let location = null;
      try {
        const loc = await getRiderLocation(order.rider_id);
        if (loc.lat !== null && loc.lng !== null) {
          location = {
            lat: loc.lat,
            lng: loc.lng,
            updated_at: loc.updated_at,
            is_online: loc.is_online,
          };
        }
      } catch {
        location = null;
      }
      return {
        found: true,
        order_id: order.id,
        assigned: true,
        rider: {
          id: order.rider_id,
          name: riderRow?.name || 'Assigned Rider',
          is_online: location ? location.is_online : Boolean(riderRow?.is_online),
          last_ping_at: riderRow?.last_ping_at || null,
          location,
        },
      };
    }

    case 'get_payment_status': {
      const paymentEvents = (await pool.query(
        `SELECT event_type, status, received_at
           FROM payment_events
          WHERE order_id = $1
          ORDER BY received_at DESC
          LIMIT 5`,
        [order.id],
      )).rows;
      return {
        found: true,
        order_id: order.id,
        payment_status: order.payment_status,
        total: Number(order.total),
        events: paymentEvents,
      };
    }

    case 'explain_order_status': {
      return {
        found: true,
        order_id: order.id,
        ...explainOrderState(order),
        delay_reason: await classifyDelay(order),
      };
    }

    default:
      throw new AppError(400, 'UNKNOWN_TOOL', `Unsupported support tool: ${name}`);
  }
}

module.exports = {
  TOOL_DEFINITIONS,
  executeTool,
  loadAuthorizedOrder,
  listCustomerRecentOrders,
};
