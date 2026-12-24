const { Router } = require('express');
const { z } = require('zod');
const { validateBody } = require('../../middleware/validate');
const { authenticate, signToken } = require('../../middleware/auth');
const service = require('./auth.service');

const email = z.string().trim().toLowerCase().pipe(z.email());
const base = {
  name: z.string().trim().min(1).max(100),
  email,
  // bcrypt ignores everything past 72 bytes, so longer passwords are rejected.
  password: z
    .string()
    .min(8)
    .refine((p) => Buffer.byteLength(p) <= 72, 'Password must be at most 72 bytes'),
};
const location = z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) });

// "admin" is deliberately absent: admins are created from the command line.
const registerSchema = z.discriminatedUnion('role', [
  z.object({ ...base, role: z.literal('customer') }),
  z.object({ ...base, role: z.literal('restaurant'), location }),
  z.object({ ...base, role: z.literal('rider'), capacity: z.number().int().min(1).max(10).optional() }),
]);
const loginSchema = z.object({ email, password: z.string().min(1).max(200) });

const router = Router();

router.post('/register', validateBody(registerSchema), async (req, res) => {
  const user = await service.register(req.body);
  res.status(201).json({ user, token: signToken(user) });
});

router.post('/login', validateBody(loginSchema), async (req, res) => {
  const user = await service.login(req.body);
  res.json({ user, token: signToken(user) });
});

router.get('/me', authenticate, async (req, res) => {
  res.json({ user: await service.findById(req.user.id) });
});

module.exports = router;
