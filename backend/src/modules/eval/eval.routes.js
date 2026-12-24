const { Router } = require('express');
const { z } = require('zod');
const { validateBody } = require('../../middleware/validate');
const { signToken } = require('../../middleware/auth');
const { withTransaction } = require('../../db/pool');
const { createUser } = require('../auth/auth.service');

// The limits matter: this route is unauthenticated when the flag is on.
const count = z.number().int().min(0).max(500).default(0);
const schema = z.object({
  riders: count,
  restaurants: count,
  customers: count,
  near: z.object({ lat: z.number().min(-89).max(89), lng: z.number().min(-179).max(179) }),
  rider_capacity: z.number().int().min(1).max(10).default(1),
});

// Scatter restaurants within roughly 1 km of the requested point.
const jitter = () => (Math.random() - 0.5) * 0.018;

const router = Router();

router.post('/actors', validateBody(schema), async (req, res) => {
  const { riders, restaurants, customers, near, rider_capacity: capacity } = req.body;

  const actors = await withTransaction(async (client) => {
    const make = async (total, role, extra = () => ({}), shape = () => ({})) => {
      const list = [];
      for (let i = 1; i <= total; i += 1) {
        const user = await createUser(client, { role, name: `Eval ${role} ${i}`, ...extra() });
        list.push({ id: user.id, token: signToken(user), ...shape() });
      }
      return list;
    };
    return {
      riders: await make(riders, 'rider', () => ({ capacity }), () => ({ capacity })),
      restaurants: await make(restaurants, 'restaurant', () => ({
        location: { lat: near.lat + jitter(), lng: near.lng + jitter() },
      })),
      customers: await make(customers, 'customer'),
    };
  });

  res.status(201).json(actors);
});

module.exports = router;
