const json = (schema, example) => ({
  content: {
    'application/json': {
      schema,
      ...(example !== undefined && { example }),
    },
  },
});
const obj = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required });
const str = { type: 'string' };
const uuid = { type: 'string', format: 'uuid' };
const int = { type: 'integer' };
const num = { type: 'number' };
const bool = { type: 'boolean' };
const dateTime = { type: 'string', format: 'date-time' };
const point = obj({
  lat: { type: 'number', minimum: -90, maximum: 90 },
  lng: { type: 'number', minimum: -180, maximum: 180 },
});
const errResp = (description) => ({ description, ...json({ $ref: '#/components/schemas/Error' }) });
const bearer = [{ bearer: [] }];
const query = (name, schema) => ({ name, in: 'query', required: false, schema });
const paging = [query('limit', { type: 'integer', minimum: 1, maximum: 100 }), query('offset', { type: 'integer', minimum: 0 })];
const itemParams = [
  { name: 'id', in: 'path', required: true, schema: uuid },
  { name: 'itemId', in: 'path', required: true, schema: uuid },
];

module.exports = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Live API',
    version: '1.0.0',
    description:
      'Production-ready backend for Tomato Live: authentication, order lifecycle with idempotency, Redis GEO rider tracking, automatic dispatch with expiry fallback, live SSE tracking, HMAC-SHA256 payment webhooks, and tool-calling AI customer support.',
  },
  tags: [
    { name: 'Operations', description: 'Health checks and runtime status' },
    { name: 'Auth', description: 'Registration, login, and current user identity' },
    { name: 'Orders', description: 'Order creation, retrieval, transitions, and live tracking' },
    { name: 'Restaurants', description: 'Restaurant menu management' },
    { name: 'Riders', description: 'Rider GPS tracking and dispatch offer management' },
    { name: 'Payments', description: 'Signed payment webhook processing' },
    { name: 'Support', description: 'AI-powered customer support with real DB tools' },
    { name: 'Eval', description: 'Challenge evaluation helper endpoints (disabled unless ENABLE_EVAL_ENDPOINTS=true)' },
  ],
  components: {
    securitySchemes: {
      bearer: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
        description: 'Paste only the `token` value returned by register or login, without quotes and without the word Bearer (Swagger adds it). Each role needs its own token.',
      },
      webhookSignature: {
        type: 'apiKey',
        in: 'header',
        name: 'X-Webhook-Signature',
        description: 'HMAC-SHA256 signature over raw request bytes (`sha256=<hex>`) or timestamped payload (`t=<unix>,v1=<hex>`).',
      },
    },
    schemas: {
      Error: obj(
        {
          error: obj(
            {
              code: str,
              message: str,
              details: { type: 'array', items: obj({ field: str, message: str }, ['field', 'message']) },
            },
            ['code', 'message'],
          ),
        },
        ['error'],
      ),
      User: obj(
        {
          id: uuid,
          role: { type: 'string', enum: ['customer', 'restaurant', 'rider', 'admin'] },
          name: str,
          email: { type: 'string', nullable: true },
        },
        ['id', 'role', 'name', 'email'],
      ),
      AuthResponse: obj(
        { user: { $ref: '#/components/schemas/User' }, token: str },
        ['user', 'token'],
      ),
      MenuItem: obj({ id: uuid, name: str, price: { type: 'string', example: '290.00' }, is_available: bool }),
      OrderItemInput: obj(
        {
          menu_item_id: uuid,
          quantity: { type: 'integer', minimum: 1, maximum: 99 },
        },
        ['menu_item_id', 'quantity'],
      ),
      DeliveryLocation: point,
      CreateOrder: {
        oneOf: [
          obj(
            {
              restaurant_id: uuid,
              items: { type: 'array', items: { $ref: '#/components/schemas/OrderItemInput' }, minItems: 1, maxItems: 100 },
              delivery_lat: { type: 'number', minimum: -90, maximum: 90 },
              delivery_lng: { type: 'number', minimum: -180, maximum: 180 },
            },
            ['restaurant_id', 'items', 'delivery_lat', 'delivery_lng'],
          ),
          obj(
            {
              restaurant_id: uuid,
              items: { type: 'array', items: { $ref: '#/components/schemas/OrderItemInput' }, minItems: 1, maxItems: 100 },
              delivery: { $ref: '#/components/schemas/DeliveryLocation' },
            },
            ['restaurant_id', 'items', 'delivery'],
          ),
        ],
      },
      OrderEvent: obj(
        {
          id: int,
          type: str,
          from_status: { type: 'string', nullable: true },
          to_status: { type: 'string', nullable: true },
          actor_id: { type: 'string', format: 'uuid', nullable: true },
          data: { type: 'object' },
          created_at: dateTime,
        },
        ['id', 'type', 'created_at'],
      ),
      Order: obj(
        {
          id: uuid,
          customer_id: uuid,
          restaurant_id: uuid,
          rider_id: { type: 'string', format: 'uuid', nullable: true },
          status: { type: 'string', enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] },
          payment_status: { type: 'string', enum: ['PENDING', 'PAID', 'FAILED', 'REFUND_PENDING'] },
          total: { type: 'string', example: '580.00' },
          delivery_lat: num,
          delivery_lng: num,
          items: { type: 'array', items: { type: 'object' } },
          events: { type: 'array', items: { $ref: '#/components/schemas/OrderEvent' } },
          created_at: dateTime,
          updated_at: dateTime,
        },
        ['id', 'customer_id', 'restaurant_id', 'status', 'payment_status', 'total', 'items', 'events'],
      ),
      OrderStatusUpdate: obj(
        {
          status: { type: 'string', enum: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] },
        },
        ['status'],
      ),
      RiderLocationUpdate: point,
      RiderLocationResponse: obj(
        {
          rider_id: uuid,
          lat: { type: 'number', nullable: true },
          lng: { type: 'number', nullable: true },
          updated_at: { type: 'string', format: 'date-time', nullable: true },
          is_online: bool,
          geo_indexed: bool,
        },
        ['rider_id', 'lat', 'lng', 'updated_at', 'is_online'],
      ),
      RiderOffer: obj(
        {
          id: uuid,
          order_id: uuid,
          rider_id: uuid,
          status: { type: 'string', enum: ['PENDING', 'ACCEPTED', 'REJECTED', 'EXPIRED', 'CANCELLED'] },
          distance_m: { type: 'number', nullable: true },
          expires_at: dateTime,
          created_at: dateTime,
          responded_at: { type: 'string', format: 'date-time', nullable: true },
          order_status: str,
          order_total: str,
          delivery_lat: num,
          delivery_lng: num,
          restaurant_lat: num,
          restaurant_lng: num,
        },
        ['id', 'order_id', 'rider_id', 'status', 'expires_at'],
      ),
      PaymentWebhookPayload: obj(
        {
          event_id: { type: 'string', minLength: 1, maxLength: 255 },
          order_id: uuid,
          type: { type: 'string', example: 'payment.succeeded' },
          event_type: { type: 'string', example: 'payment.succeeded' },
          status: {
            type: 'string',
            enum: ['PENDING', 'PAID', 'FAILED', 'REFUND_PENDING', 'pending', 'paid', 'failed', 'succeeded', 'refund_pending'],
          },
          amount: { type: 'number', exclusiveMinimum: 0 },
          currency: { type: 'string', example: 'INR' },
          provider_reference: str,
        },
        ['event_id', 'order_id'],
      ),
      PaymentWebhookResponse: obj(
        {
          received: bool,
          duplicate: bool,
          applied: bool,
          event_id: str,
          order_id: uuid,
          payment_status: { type: 'string', enum: ['PENDING', 'PAID', 'FAILED', 'REFUND_PENDING'] },
          order_status: str,
        },
        ['received', 'duplicate', 'event_id', 'order_id', 'payment_status'],
      ),
      SupportAskRequest: obj(
        {
          question: { type: 'string', minLength: 1, maxLength: 1000 },
          order_id: uuid,
        },
        ['question'],
      ),
      SupportAskResponse: obj(
        {
          answer: str,
          mode: { type: 'string', enum: ['ai', 'fallback'] },
          provider: { type: 'string', enum: ['openai', 'gemini', 'fallback'] },
          fallback_reason: str,
          order_id: { type: 'string', format: 'uuid', nullable: true },
          tools_used: {
            type: 'array',
            items: obj({ name: str, result: { type: 'object' } }, ['name', 'result']),
          },
          data: { type: 'object' },
        },
        ['answer', 'mode', 'provider', 'order_id', 'tools_used', 'data'],
      ),
    },
  },
  paths: {
    '/health': {
      get: {
        tags: ['Operations'],
        summary: 'Check health of API, PostgreSQL and Redis',
        responses: {
          200: { description: 'All dependencies healthy', ...json(obj({ status: str, postgres: str, redis: str }), { status: 'ok', postgres: 'up', redis: 'up' }) },
          503: { description: 'One or more dependencies unavailable', ...json(obj({ status: str, postgres: str, redis: str }), { status: 'degraded', postgres: 'up', redis: 'down' }) },
        },
      },
    },
    '/api/auth/register': {
      post: {
        tags: ['Auth'],
        summary: 'Register a customer, restaurant or rider account (admin registration blocked)',
        requestBody: json(
          obj(
            {
              role: { type: 'string', enum: ['customer', 'restaurant', 'rider'] },
              name: str,
              email: { type: 'string', format: 'email' },
              password: { type: 'string', minLength: 8, maxLength: 72 },
              location: point,
              capacity: { type: 'integer', minimum: 1, maximum: 10 },
            },
            ['role', 'name', 'email', 'password'],
          ),
          { role: 'customer', name: 'Asha', email: 'asha@example.com', password: 'strong-password' },
        ),
        description: 'For `restaurant`, also send `location`: {"lat":30.9,"lng":75.8}. For `rider`, `capacity` is optional.',
        responses: {
          201: { description: 'User created', ...json({ $ref: '#/components/schemas/AuthResponse' }) },
          400: errResp('Validation error'),
          409: errResp('Email already registered'),
        },
      },
    },
    '/api/auth/login': {
      post: {
        tags: ['Auth'],
        summary: 'Log in with email and password',
        requestBody: json(
          obj({ email: { type: 'string', format: 'email' }, password: str }),
          { email: 'asha@example.com', password: 'strong-password' },
        ),
        responses: {
          200: { description: 'Authenticated', ...json({ $ref: '#/components/schemas/AuthResponse' }) },
          400: errResp('Validation error'),
          401: errResp('Invalid credentials'),
        },
      },
    },
    '/api/auth/me': {
      get: {
        tags: ['Auth'],
        summary: 'Return current authenticated user',
        description: 'Roles: any authenticated role.',
        security: bearer,
        responses: {
          200: { description: 'Current user', ...json(obj({ user: { $ref: '#/components/schemas/User' } })) },
          401: errResp('Missing or invalid bearer token'),
        },
      },
    },
    '/api/eval/actors': {
      post: {
        tags: ['Eval'],
        summary: 'Create evaluation actors (requires ENABLE_EVAL_ENDPOINTS=true)',
        requestBody: json(
          obj({ riders: int, restaurants: int, customers: int, near: point, rider_capacity: int }, ['near']),
          { riders: 3, restaurants: 2, customers: 2, near: { lat: 30.9, lng: 75.8 }, rider_capacity: 2 },
        ),
        responses: {
          201: { description: 'Evaluation actors created' },
          400: errResp('Validation error or oversized counts'),
          404: errResp('Eval endpoints disabled'),
        },
      },
    },
    '/api/orders': {
      get: {
        tags: ['Orders'],
        summary: 'List your orders',
        description: 'Customers, restaurants and riders see their own orders; admins see all. Newest first.',
        security: bearer,
        parameters: [query('status', { type: 'string', enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] }), ...paging],
        responses: {
          200: { description: 'Orders', ...json(obj({ orders: { type: 'array', items: { type: 'object' } } })) },
          400: errResp('Invalid query'),
          401: errResp('Unauthenticated'),
        },
      },
      post: {
        tags: ['Orders'],
        summary: 'Create an order idempotently',
        description: 'Roles: `customer` only. Requires `Idempotency-Key` header; replaying the same key and body returns HTTP 200 with the original order, while reusing the key with a different body returns HTTP 409.',
        security: bearer,
        parameters: [{
          name: 'Idempotency-Key',
          in: 'header',
          required: true,
          description: 'Client-generated idempotency key unique per customer order request.',
          schema: { type: 'string', maxLength: 255, minLength: 1 },
          example: 'ord-req-001',
        }],
        requestBody: json(
          { $ref: '#/components/schemas/CreateOrder' },
          {
            restaurant_id: '11111111-1111-4111-8111-111111111111',
            items: [{ menu_item_id: '22222222-2222-4222-8222-222222222222', quantity: 2 }],
            delivery_lat: 30.91,
            delivery_lng: 75.81,
          },
        ),
        responses: {
          201: { description: 'Order created', ...json({ $ref: '#/components/schemas/Order' }) },
          200: { description: 'Idempotent replay of existing order', ...json({ $ref: '#/components/schemas/Order' }) },
          400: errResp('Missing Idempotency-Key or invalid payload/items'),
          401: errResp('Unauthenticated'),
          403: errResp('Only customers can create orders'),
          404: errResp('Restaurant not found'),
          409: errResp('Idempotency key conflict or request in progress'),
        },
      },
    },
    '/api/orders/{id}': {
      get: {
        tags: ['Orders'],
        summary: 'Retrieve an order with item snapshots and event history',
        description: 'Roles: owning `customer`, owning `restaurant`, assigned `rider`, or `admin`.',
        security: bearer,
        parameters: [{ name: 'id', in: 'path', required: true, schema: uuid }],
        responses: {
          200: { description: 'Order details', ...json({ $ref: '#/components/schemas/Order' }) },
          400: errResp('Invalid order ID'),
          401: errResp('Unauthenticated'),
          403: errResp('Forbidden'),
          404: errResp('Order not found'),
        },
      },
    },
    '/api/orders/{id}/status': {
      post: {
        tags: ['Orders'],
        summary: 'Transition an order status',
        description:
          'Roles enforced per transition. `PLACED -> ACCEPTED` requires `payment_status = PAID`. `ACCEPTED -> READY` automatically triggers rider dispatch when unassigned. `DELIVERED` or `CANCELLED` releases assigned rider capacity and cancels pending offers.',
        security: bearer,
        parameters: [{ name: 'id', in: 'path', required: true, schema: uuid }],
        requestBody: json({ $ref: '#/components/schemas/OrderStatusUpdate' }, { status: 'READY' }),
        responses: {
          200: { description: 'Updated order', ...json({ $ref: '#/components/schemas/Order' }) },
          400: errResp('Validation error'),
          401: errResp('Unauthenticated'),
          403: errResp('Forbidden for role/ownership'),
          404: errResp('Order not found'),
          409: errResp('Invalid transition or PAYMENT_REQUIRED'),
        },
      },
    },
    '/api/orders/{id}/track': {
      get: {
        tags: ['Orders'],
        summary: 'Live order tracking stream (Server-Sent Events)',
        description:
          'Roles: owning `customer`, owning `restaurant`, assigned `rider`, or `admin`. Streams `snapshot` (including Haversine `eta`, `eta_minutes`, and `distance_km` when coordinates are available), `order_status`, `payment_status`, `rider_assigned`, sanitized `dispatch_offer`, `dispatch_pending`, `rider_location` (with updated Haversine ETA), and periodic `: heartbeat` comments.',
        security: bearer,
        parameters: [{ name: 'id', in: 'path', required: true, schema: uuid }],
        responses: {
          200: {
            description: 'SSE stream opened',
            content: {
              'text/event-stream': {
                schema: str,
                example: 'event: snapshot\ndata: {"order_id":"...","status":"READY","payment_status":"PAID"}\n\n',
              },
            },
          },
          400: errResp('Invalid order ID'),
          401: errResp('Unauthenticated'),
          403: errResp('Forbidden — no cross-customer leakage'),
          404: errResp('Order not found'),
        },
      },
    },
    '/api/restaurants': {
      get: {
        tags: ['Restaurants'],
        summary: 'Browse restaurants',
        description: 'Roles: any authenticated role. Newest first.',
        security: bearer,
        parameters: paging,
        responses: {
          200: { description: 'Restaurants', ...json(obj({ restaurants: { type: 'array', items: obj({ id: uuid, name: str, lat: num, lng: num, menu_item_count: int }) } })) },
          400: errResp('Invalid limit or offset'),
          401: errResp('Unauthenticated'),
        },
      },
    },
    '/api/restaurants/{id}/menu/{itemId}': {
      patch: {
        tags: ['Restaurants'],
        summary: 'Update a menu item',
        description: 'Roles: `restaurant` matching `:id` only. Send any of name, price, is_available.',
        security: bearer,
        parameters: itemParams,
        requestBody: json(obj({ name: str, price: num, is_available: bool }, []), { price: 320 }),
        responses: {
          200: { description: 'Updated item', ...json({ $ref: '#/components/schemas/MenuItem' }) },
          400: errResp('Validation error'),
          401: errResp('Unauthenticated'),
          403: errResp('Forbidden'),
          404: errResp('Menu item not found'),
        },
      },
      delete: {
        tags: ['Restaurants'],
        summary: 'Remove a menu item from sale',
        description: 'Roles: `restaurant` matching `:id` only. The item is marked unavailable; past orders keep it.',
        security: bearer,
        parameters: itemParams,
        responses: {
          200: { description: 'Item marked unavailable', ...json({ $ref: '#/components/schemas/MenuItem' }) },
          401: errResp('Unauthenticated'),
          403: errResp('Forbidden'),
          404: errResp('Menu item not found'),
        },
      },
    },
    '/api/restaurants/{id}/menu': {
      post: {
        tags: ['Restaurants'],
        summary: 'Add a menu item',
        description: 'Roles: `restaurant` matching `:id` only.',
        security: bearer,
        parameters: [{ name: 'id', in: 'path', required: true, schema: uuid }],
        requestBody: json(
          obj({ name: { type: 'string', minLength: 1, maxLength: 100 }, price: { type: 'number', minimum: 0.01, maximum: 100000 }, is_available: bool }, ['name', 'price']),
          { name: 'Paneer Tikka', price: 290 },
        ),
        responses: {
          201: { description: 'Menu item created', ...json({ $ref: '#/components/schemas/MenuItem' }) },
          400: errResp('Validation error'),
          401: errResp('Unauthenticated'),
          403: errResp('Wrong role or another restaurant'),
        },
      },
      get: {
        tags: ['Restaurants'],
        summary: 'List available menu items',
        description: 'Roles: any authenticated role.',
        security: bearer,
        parameters: [{ name: 'id', in: 'path', required: true, schema: uuid }],
        responses: {
          200: { description: 'Menu', ...json(obj({ restaurant_id: uuid, items: { type: 'array', items: { $ref: '#/components/schemas/MenuItem' } } })) },
          400: errResp('Invalid restaurant ID'),
          401: errResp('Unauthenticated'),
          404: errResp('Restaurant not found'),
        },
      },
    },
    '/api/riders/{id}/location': {
      post: {
        tags: ['Riders'],
        summary: 'Update rider live GPS location',
        description: 'Roles: `rider` matching `:id` only. Stores coordinates in Redis GEO (`riders:locations`), timestamp metadata, and PostgreSQL `riders.last_ping_at`. Riders without updates for 60s (configurable) are detected offline.',
        security: bearer,
        parameters: [{ name: 'id', in: 'path', required: true, schema: uuid }],
        requestBody: json({ $ref: '#/components/schemas/RiderLocationUpdate' }, { lat: 30.901, lng: 75.8573 }),
        responses: {
          200: { description: 'Location stored', ...json({ $ref: '#/components/schemas/RiderLocationResponse' }) },
          400: errResp('Invalid coordinates or rider ID'),
          401: errResp('Unauthenticated'),
          403: errResp('Wrong role or cross-rider update'),
          404: errResp('Rider not found'),
          503: errResp('Location store (Redis) temporarily unavailable'),
        },
      },
      get: {
        tags: ['Riders'],
        summary: 'Get latest rider location and online/offline status',
        description: 'Roles: `rider` matching `:id`, or `admin`. Lazily detects offline status after 60 seconds without updates.',
        security: bearer,
        parameters: [{ name: 'id', in: 'path', required: true, schema: uuid }],
        responses: {
          200: { description: 'Latest rider location', ...json({ $ref: '#/components/schemas/RiderLocationResponse' }) },
          400: errResp('Invalid rider ID'),
          401: errResp('Unauthenticated'),
          403: errResp('Forbidden'),
          404: errResp('Rider not found'),
        },
      },
    },
    '/api/riders/{id}/offers': {
      get: {
        tags: ['Riders'],
        summary: 'List delivery dispatch offers for a rider',
        description: 'Roles: `rider` matching `:id`, or `admin`. Automatically expires overdue 30-second offers and triggers fallback dispatch before returning results.',
        security: bearer,
        parameters: [
          { name: 'id', in: 'path', required: true, schema: uuid },
          {
            name: 'status',
            in: 'query',
            required: false,
            schema: { type: 'string', enum: ['PENDING', 'ACCEPTED', 'REJECTED', 'EXPIRED', 'CANCELLED', 'ALL'], default: 'PENDING' },
          },
        ],
        responses: {
          200: {
            description: 'Rider offers',
            ...json(obj({ rider_id: uuid, offers: { type: 'array', items: { $ref: '#/components/schemas/RiderOffer' } } })),
          },
          400: errResp('Invalid ID or status filter'),
          401: errResp('Unauthenticated'),
          403: errResp('Forbidden'),
          404: errResp('Rider not found'),
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/accept': {
      post: {
        tags: ['Riders'],
        summary: 'Atomically accept a pending delivery offer',
        description: 'Roles: `rider` matching `:id` only. Uses PostgreSQL transactions and row locks (`FOR UPDATE`) in deterministic order to prevent duplicate assignments, double acceptance, and capacity violations.',
        security: bearer,
        parameters: [
          { name: 'id', in: 'path', required: true, schema: uuid },
          { name: 'offerId', in: 'path', required: true, schema: uuid },
        ],
        responses: {
          200: { description: 'Offer accepted and order assigned' },
          400: errResp('Invalid ID format'),
          401: errResp('Unauthenticated'),
          403: errResp('Wrong role or cross-rider offer'),
          404: errResp('Offer or order not found'),
          409: errResp('OFFER_EXPIRED, OFFER_ALREADY_ACCEPTED, ORDER_ALREADY_ASSIGNED, or RIDER_AT_CAPACITY'),
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/reject': {
      post: {
        tags: ['Riders'],
        summary: 'Reject a pending delivery offer and trigger fallback dispatch',
        description: 'Roles: `rider` matching `:id` only. Marks offer `REJECTED`, logs `DISPATCH_REJECTED`, and immediately offers the order to the next nearest eligible rider.',
        security: bearer,
        parameters: [
          { name: 'id', in: 'path', required: true, schema: uuid },
          { name: 'offerId', in: 'path', required: true, schema: uuid },
        ],
        responses: {
          200: { description: 'Offer rejected and fallback dispatch attempted' },
          400: errResp('Invalid ID format'),
          401: errResp('Unauthenticated'),
          403: errResp('Wrong role or cross-rider offer'),
          404: errResp('Offer not found'),
          409: errResp('Offer already expired/rejected/accepted'),
        },
      },
    },
    '/api/payments/webhook': {
      post: {
        tags: ['Payments'],
        summary: 'Process signed payment webhook event',
        description:
          'Public webhook secured by HMAC-SHA256 signature verification over the exact raw request body. Supports `X-Webhook-Signature: t=<unix>,v1=<hex>` (recommended, replay-window checked) or `X-Webhook-Signature: sha256=<hex>` (optionally paired with `X-Webhook-Timestamp`). Event IDs are persisted idempotently in `payment_events`.',
        parameters: [
          {
            name: 'X-Signature',
            in: 'header',
            required: false,
            schema: str,
            description: '`t=<unix>,v1=<hex>`, where hex is HMAC-SHA256 of `<t>.<raw body>`. Send this or X-Webhook-Signature.',
          },
          {
            name: 'X-Webhook-Signature',
            in: 'header',
            required: false,
            schema: str,
            description: 'HMAC-SHA256 hex signature over raw body (`sha256=<hex>` or `t=<unix>,v1=<hex>`).',
          },
          {
            name: 'X-Webhook-Timestamp',
            in: 'header',
            required: false,
            schema: str,
            description: 'Optional Unix epoch seconds timestamp for replay protection.',
          },
        ],
        requestBody: json(
          { $ref: '#/components/schemas/PaymentWebhookPayload' },
          { event_id: 'evt_12345', order_id: '11111111-1111-4111-8111-111111111111', type: 'payment.succeeded', amount: 580, currency: 'INR' },
        ),
        responses: {
          200: { description: 'Event processed or idempotent duplicate acknowledged', ...json({ $ref: '#/components/schemas/PaymentWebhookResponse' }) },
          400: errResp('Invalid JSON, validation failure, or amount mismatch'),
          401: errResp('Missing/invalid signature or expired webhook timestamp'),
          404: errResp('Order not found'),
          503: errResp('Webhook secret not configured'),
        },
      },
    },
    '/api/support/ask': {
      post: {
        tags: ['Support'],
        summary: 'Ask the AI customer support assistant',
        description:
          'Roles: any authenticated role; all underlying PostgreSQL tools (`get_order_status`, `get_delivery_info`, `get_rider_info`, `get_payment_status`, `explain_order_status`) enforce strict order ownership. Falls back safely to deterministic tool calling when AI credentials are absent or the provider errors.',
        security: bearer,
        requestBody: json(
          { $ref: '#/components/schemas/SupportAskRequest' },
          { question: 'Where is my order and has my payment gone through?', order_id: '11111111-1111-4111-8111-111111111111' },
        ),
        responses: {
          200: { description: 'Grounded support response', ...json({ $ref: '#/components/schemas/SupportAskResponse' }) },
          400: errResp('Validation error'),
          401: errResp('Unauthenticated'),
          403: errResp('Attempted access to another user\'s order'),
        },
      },
    },
  },
};
