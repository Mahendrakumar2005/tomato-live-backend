const { AppError } = require('../lib/errors');
const logger = require('../lib/logger');

// Every error leaves the API in one shape: { error: { code, message, details? } }
const body = (code, message, details) => ({ error: { code, message, ...(details && { details }) } });

function notFound(req, res) {
  res.status(404).json(body('NOT_FOUND', `No route for ${req.method} ${req.path}`));
}

// eslint-disable-next-line no-unused-vars
function errorHandler(err, req, res, next) {
  if (err instanceof AppError) {
    return res.status(err.status).json(body(err.code, err.message, err.details));
  }
  if (err.type === 'entity.parse.failed') {
    return res.status(400).json(body('INVALID_JSON', 'Request body is not valid JSON'));
  }
  if (err.type === 'entity.too.large') {
    return res.status(413).json(body('PAYLOAD_TOO_LARGE', 'Request body is too large'));
  }
  if (err.code === '22P02') {
    return res.status(400).json(body('VALIDATION_ERROR', 'Invalid identifier or input format'));
  }
  logger.error({ err, path: req.path }, 'Unhandled error');
  return res.status(500).json(body('INTERNAL_ERROR', 'Something went wrong'));
}

module.exports = { notFound, errorHandler };
