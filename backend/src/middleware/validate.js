const { AppError } = require('../lib/errors');

/** Replace req.body with the parsed value, or answer 400 with field-level details. */
const validateBody = (schema) => (req, res, next) => {
  const result = schema.safeParse(req.body ?? {});
  if (!result.success) {
    const details = result.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message }));
    throw new AppError(400, 'VALIDATION_ERROR', 'Request validation failed', details);
  }
  req.body = result.data;
  next();
};

module.exports = { validateBody };
