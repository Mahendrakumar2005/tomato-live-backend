const { Router } = require('express');
const { z } = require('zod');
const { authenticate } = require('../../middleware/auth');
const { validateBody } = require('../../middleware/validate');
const { AppError } = require('../../lib/errors');
const { updateRiderLocation, getRiderLocation } = require('./riders.service');
const { listRiderOffers, acceptOffer, rejectOffer } = require('../dispatch/dispatch.service');

const uuidSchema = z.string().uuid();
const locationSchema = z.object({
  lat: z.number().finite().min(-90).max(90),
  lng: z.number().finite().min(-180).max(180),
});
const offerStatusFilter = z.enum(['PENDING', 'ACCEPTED', 'REJECTED', 'EXPIRED', 'CANCELLED', 'ALL']);

function assertValidUuid(id) {
  if (!uuidSchema.safeParse(id).success) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Invalid ID format');
  }
}

const router = Router();

router.post('/:id/location', authenticate, validateBody(locationSchema), async (req, res) => {
  if (req.user.role !== 'rider') {
    throw new AppError(403, 'FORBIDDEN', 'Only riders can update rider location');
  }
  assertValidUuid(req.params.id);
  if (req.user.id !== req.params.id) {
    throw new AppError(403, 'FORBIDDEN', 'Cannot update another rider\'s location');
  }
  const result = await updateRiderLocation(req.params.id, req.body);
  res.json(result);
});

router.get('/:id/location', authenticate, async (req, res) => {
  assertValidUuid(req.params.id);
  if (req.user.role !== 'admin' && (req.user.role !== 'rider' || req.user.id !== req.params.id)) {
    throw new AppError(403, 'FORBIDDEN', 'Cannot view this rider\'s location');
  }
  const result = await getRiderLocation(req.params.id);
  res.json(result);
});

router.get('/:id/offers', authenticate, async (req, res) => {
  assertValidUuid(req.params.id);
  if (req.user.role !== 'admin' && (req.user.role !== 'rider' || req.user.id !== req.params.id)) {
    throw new AppError(403, 'FORBIDDEN', 'Cannot view another rider\'s offers');
  }
  const rawStatus = (req.query.status || 'PENDING').toString().toUpperCase();
  const parsed = offerStatusFilter.safeParse(rawStatus);
  if (!parsed.success) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Invalid status filter');
  }
  const offers = await listRiderOffers(req.params.id, { status: parsed.data });
  res.json({ rider_id: req.params.id, offers });
});

router.post('/:id/offers/:offerId/accept', authenticate, async (req, res) => {
  if (req.user.role !== 'rider') {
    throw new AppError(403, 'FORBIDDEN', 'Only riders can accept delivery offers');
  }
  assertValidUuid(req.params.id);
  assertValidUuid(req.params.offerId);
  if (req.user.id !== req.params.id) {
    throw new AppError(403, 'FORBIDDEN', 'Cannot accept another rider\'s offer');
  }
  const result = await acceptOffer(req.params.id, req.params.offerId);
  res.json(result);
});

router.post('/:id/offers/:offerId/reject', authenticate, async (req, res) => {
  if (req.user.role !== 'rider') {
    throw new AppError(403, 'FORBIDDEN', 'Only riders can reject delivery offers');
  }
  assertValidUuid(req.params.id);
  assertValidUuid(req.params.offerId);
  if (req.user.id !== req.params.id) {
    throw new AppError(403, 'FORBIDDEN', 'Cannot reject another rider\'s offer');
  }
  const result = await rejectOffer(req.params.id, req.params.offerId);
  res.json(result);
});

module.exports = router;
