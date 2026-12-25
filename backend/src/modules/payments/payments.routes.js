const { Router } = require('express');
const { z } = require('zod');
const env = require('../../config/env');
const { AppError } = require('../../lib/errors');
const { verifyWebhookSignature, processPaymentEvent } = require('./payments.service');

const webhookPayloadSchema = z.object({
  event_id: z.string().trim().min(1).max(255),
  order_id: z.string().uuid(),
  type: z.string().trim().min(1).max(100).optional(),
  event_type: z.string().trim().min(1).max(100).optional(),
  status: z.enum(['PENDING', 'PAID', 'FAILED', 'REFUND_PENDING', 'pending', 'paid', 'failed', 'succeeded', 'refund_pending']).optional(),
  amount: z.number().finite().positive().optional(),
  currency: z.string().trim().min(3).max(10).optional(),
  provider_reference: z.string().trim().max(255).optional(),
});

const router = Router();

router.post('/webhook', async (req, res) => {
  const secret = req.app.get('webhookSecret') !== undefined
    ? req.app.get('webhookSecret')
    : env.PAYMENT_WEBHOOK_SECRET;
  const toleranceSeconds = req.app.get('webhookToleranceSeconds') || env.PAYMENT_WEBHOOK_TOLERANCE_SECONDS;

  const signatureHeader = req.get('X-Webhook-Signature') || req.get('X-Signature') || req.get('Stripe-Signature');
  const timestampHeader = req.get('X-Webhook-Timestamp');

  verifyWebhookSignature({
    rawBody: req.body,
    signatureHeader,
    timestampHeader,
    secret,
    toleranceSeconds,
  });

  let parsedJson;
  try {
    parsedJson = JSON.parse(req.body.toString('utf8'));
  } catch {
    throw new AppError(400, 'INVALID_JSON', 'Request body is not valid JSON');
  }

  const parsed = webhookPayloadSchema.safeParse(parsedJson);
  if (!parsed.success) {
    const details = parsed.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message }));
    throw new AppError(400, 'VALIDATION_ERROR', 'Request validation failed', details);
  }

  const result = await processPaymentEvent(parsed.data);
  res.status(200).json(result);
});

module.exports = router;
