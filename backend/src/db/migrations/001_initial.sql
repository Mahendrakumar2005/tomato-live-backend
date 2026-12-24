CREATE TYPE user_role AS ENUM ('customer', 'restaurant', 'rider', 'admin');
CREATE TYPE order_status AS ENUM ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED');
CREATE TYPE payment_status AS ENUM ('PENDING', 'PAID', 'FAILED', 'REFUND_PENDING');
CREATE TYPE offer_status AS ENUM ('PENDING', 'ACCEPTED', 'REJECTED', 'EXPIRED', 'CANCELLED');

CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role          user_role NOT NULL,
  name          text NOT NULL,
  email         text UNIQUE,          -- NULL for evaluation actors (token only)
  password_hash text,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE restaurants (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  lat     double precision NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lng     double precision NOT NULL CHECK (lng BETWEEN -180 AND 180)
);

CREATE TABLE riders (
  user_id      uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  capacity     integer NOT NULL DEFAULT 1 CHECK (capacity BETWEEN 1 AND 10),
  active_count integer NOT NULL DEFAULT 0,
  is_online    boolean NOT NULL DEFAULT false,
  last_ping_at timestamptz,
  -- The database itself refuses to overload a rider.
  CONSTRAINT rider_within_capacity CHECK (active_count >= 0 AND active_count <= capacity)
);

CREATE TABLE menu_items (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants(user_id) ON DELETE CASCADE,
  name          text NOT NULL,
  price         numeric(10,2) NOT NULL CHECK (price > 0),
  is_available  boolean NOT NULL DEFAULT true
);
CREATE INDEX menu_items_restaurant_idx ON menu_items (restaurant_id);

CREATE TABLE orders (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id    uuid NOT NULL REFERENCES users(id),
  restaurant_id  uuid NOT NULL REFERENCES restaurants(user_id),
  rider_id       uuid REFERENCES riders(user_id),  -- one column: at most one rider
  status         order_status NOT NULL DEFAULT 'PLACED',
  payment_status payment_status NOT NULL DEFAULT 'PENDING',
  total          numeric(12,2) NOT NULL CHECK (total >= 0),
  delivery_lat   double precision CHECK (delivery_lat BETWEEN -90 AND 90),
  delivery_lng   double precision CHECK (delivery_lng BETWEEN -180 AND 180),
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT paid_before_acceptance CHECK (
    status IN ('PLACED', 'CANCELLED') OR payment_status = 'PAID'
  ),
  CONSTRAINT rider_needed_for_pickup CHECK (
    status NOT IN ('PICKED_UP', 'DELIVERED') OR rider_id IS NOT NULL
  )
);
CREATE INDEX orders_customer_idx ON orders (customer_id, created_at DESC);
CREATE INDEX orders_restaurant_idx ON orders (restaurant_id, created_at DESC);
CREATE INDEX orders_rider_idx ON orders (rider_id) WHERE rider_id IS NOT NULL;
CREATE INDEX orders_awaiting_dispatch_idx ON orders (created_at)
  WHERE status = 'READY' AND rider_id IS NULL;

CREATE TABLE order_items (
  id           bigserial PRIMARY KEY,
  order_id     uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  menu_item_id uuid REFERENCES menu_items(id),
  name         text NOT NULL,
  unit_price   numeric(10,2) NOT NULL CHECK (unit_price >= 0),
  quantity     integer NOT NULL CHECK (quantity > 0)
);
CREATE INDEX order_items_order_idx ON order_items (order_id);

CREATE TABLE order_events (
  id          bigserial PRIMARY KEY,
  order_id    uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  type        text NOT NULL,
  from_status order_status,
  to_status   order_status,
  actor_id    uuid REFERENCES users(id),
  data        jsonb NOT NULL DEFAULT '{}',
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX order_events_order_idx ON order_events (order_id, id);

CREATE TABLE idempotency_keys (
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key          text NOT NULL,
  request_hash text NOT NULL,
  order_id     uuid REFERENCES orders(id) ON DELETE CASCADE,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, key)
);

CREATE TABLE offers (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id     uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  rider_id     uuid NOT NULL REFERENCES riders(user_id) ON DELETE CASCADE,
  status       offer_status NOT NULL DEFAULT 'PENDING',
  expires_at   timestamptz NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  responded_at timestamptz
);
-- At most one live offer, and at most one accepted offer, per order.
CREATE UNIQUE INDEX offers_one_pending_per_order ON offers (order_id) WHERE status = 'PENDING';
CREATE UNIQUE INDEX offers_one_accepted_per_order ON offers (order_id) WHERE status = 'ACCEPTED';
CREATE INDEX offers_rider_idx ON offers (rider_id, status);

CREATE TABLE payment_events (
  event_id    text PRIMARY KEY,       -- a replayed event cannot be inserted twice
  order_id    uuid REFERENCES orders(id),
  payload     jsonb NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);
