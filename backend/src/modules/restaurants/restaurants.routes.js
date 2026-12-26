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

function assertValidUuid(id) {
  if (!z.string().uuid().safeParse(id).success) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Invalid restaurant ID format');
  }
}

const router = Router();

router.post('/:id/menu', authenticate, validateBody(itemSchema), async (req, res) => {
  assertValidUuid(req.params.id);
  if (req.user.role !== 'restaurant' || req.user.id !== req.params.id) {
    throw new AppError(403, 'FORBIDDEN', 'Only the owning restaurant can edit this menu');
  }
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

module.exports = router;
