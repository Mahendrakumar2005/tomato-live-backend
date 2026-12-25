const { Router } = require('express');
const { z } = require('zod');
const { authenticate } = require('../../middleware/auth');
const { validateBody } = require('../../middleware/validate');
const { askSupport } = require('./support.service');

const askSchema = z.object({
  question: z.string().trim().min(1).max(1000),
  order_id: z.string().uuid().optional(),
});

const router = Router();

router.post('/ask', authenticate, validateBody(askSchema), async (req, res) => {
  const result = await askSupport({
    question: req.body.question,
    orderId: req.body.order_id,
    actor: req.user,
    aiConfig: req.app.get('aiConfig') || null,
  });
  res.json(result);
});

module.exports = router;
