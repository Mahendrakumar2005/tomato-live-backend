const { Router } = require('express');
const { z } = require('zod');
const { pool } = require('../../db/pool');
const { authenticate } = require('../../middleware/auth');
const { validateBody } = require('../../middleware/validate');
const { AppError } = require('../../lib/errors');

const itemSchema = z.object({
  name: z.string().trim().min(1).max(100),
  price: z.number().min(0.01).max(100000).multipleOf(0.01),
  is_available: z.boolean().default(true),
});

const patchSchema = z.object({
  name: itemSchema.shape.name.optional(),
  price: itemSchema.shape.price.optional(),
  is_available: z.boolean().optional(),
}).refine((v) => Object.keys(v).length > 0, 'Provide name, price or is_available');

const pageSchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

function assertValidUuid(id) {
  if (!z.string().uuid().safeParse(id).success) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Invalid ID format');
  }
}

function assertOwner(req) {
  assertValidUuid(req.params.id);
  if (req.user.role !== 'restaurant' || req.user.id !== req.params.id) {
    throw new AppError(403, 'FORBIDDEN', 'Only the owning restaurant can edit this menu');
  }
}

/** Update only the supplied columns of one of this restaurant's items. */
async function updateItem(restaurantId, itemId, { name = null, price = null, is_available: isAvailable = null }) {
  assertValidUuid(itemId);
  const { rows } = await pool.query(
    `UPDATE menu_items
        SET name = COALESCE($3, name), price = COALESCE($4, price), is_available = COALESCE($5, is_available)
      WHERE id = $1 AND restaurant_id = $2
      RETURNING id, name, price, is_available`,
    [itemId, restaurantId, name, price, isAvailable],
  );
  if (!rows[0]) throw new AppError(404, 'NOT_FOUND', 'Menu item not found');
  return rows[0];
}

const router = Router();

router.get('/', authenticate, async (req, res) => {
  const page = pageSchema.safeParse(req.query);
  if (!page.success) throw new AppError(400, 'VALIDATION_ERROR', 'Invalid limit or offset');
  const { rows } = await pool.query(
    `SELECT r.user_id AS id, u.name, r.lat, r.lng,
            (SELECT count(*)::int FROM menu_items m WHERE m.restaurant_id = r.user_id AND m.is_available) AS menu_item_count
       FROM restaurants r
       JOIN users u ON u.id = r.user_id
      ORDER BY u.created_at DESC, r.user_id
      LIMIT $1 OFFSET $2`,
    [page.data.limit, page.data.offset],
  );
  res.json({ restaurants: rows });
});

router.post('/:id/menu', authenticate, validateBody(itemSchema), async (req, res) => {
  assertOwner(req);
  const { name, price, is_available: isAvailable } = req.body;
  const { rows } = await pool.query(
    `INSERT INTO menu_items (restaurant_id, name, price, is_available)
     VALUES ($1, $2, $3, $4) RETURNING id, name, price, is_available`,
    [req.params.id, name, price, isAvailable],
  );
  res.status(201).json(rows[0]);
});

router.get('/:id/menu', authenticate, async (req, res) => {
  assertValidUuid(req.params.id);
  const restaurant = await pool.query('SELECT 1 FROM restaurants WHERE user_id = $1', [req.params.id]);
  if (!restaurant.rowCount) throw new AppError(404, 'NOT_FOUND', 'Restaurant not found');
  const { rows } = await pool.query(
    'SELECT id, name, price, is_available FROM menu_items WHERE restaurant_id = $1 AND is_available ORDER BY name, id',
    [req.params.id],
  );
  res.json({ restaurant_id: req.params.id, items: rows });
});

router.patch('/:id/menu/:itemId', authenticate, validateBody(patchSchema), async (req, res) => {
  assertOwner(req);
  res.json(await updateItem(req.params.id, req.params.itemId, req.body));
});

// Items are hidden rather than deleted, because past orders still reference them.
router.delete('/:id/menu/:itemId', authenticate, async (req, res) => {
  assertOwner(req);
  res.json(await updateItem(req.params.id, req.params.itemId, { is_available: false }));
});

module.exports = router;
