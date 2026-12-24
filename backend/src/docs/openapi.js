// Only endpoints that are actually implemented are listed here.
const json = (schema) => ({ content: { 'application/json': { schema } } });
const obj = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required });
const str = { type: 'string' };
const int = { type: 'integer' };
const num = { type: 'number' };
const point = obj({ lat: num, lng: num });
const responses = (ok, ...others) =>
  Object.fromEntries([
    [ok, { description: 'Success' }],
    ...others.map((code) => [code, { description: 'Error', ...json({ $ref: '#/components/schemas/Error' }) }]),
  ]);

module.exports = {
  openapi: '3.0.3',
  info: { title: 'Tomato Live API', version: '0.1.0' },
  components: {
    securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
    schemas: {
      Error: obj({ error: obj({ code: str, message: str, details: { type: 'array', items: {} } }, ['code', 'message']) }),
    },
  },
  paths: {
    '/health': { get: { summary: 'Health of API, PostgreSQL and Redis', responses: responses(200, 503) } },
    '/api/auth/register': {
      post: {
        summary: 'Register a customer, restaurant or rider',
        requestBody: json(
          obj(
            {
              role: { type: 'string', enum: ['customer', 'restaurant', 'rider'] },
              name: str,
              email: str,
              password: str,
              location: point,
              capacity: int,
            },
            ['role', 'name', 'email', 'password'],
          ),
        ),
        responses: responses(201, 400, 409),
      },
    },
    '/api/auth/login': {
      post: { summary: 'Log in', requestBody: json(obj({ email: str, password: str })), responses: responses(200, 400, 401) },
    },
    '/api/auth/me': {
      get: { summary: 'Current user', security: [{ bearer: [] }], responses: responses(200, 401) },
    },
    '/api/eval/actors': {
      post: {
        summary: 'Create evaluation actors (needs ENABLE_EVAL_ENDPOINTS=true)',
        requestBody: json(
          obj({ riders: int, restaurants: int, customers: int, near: point, rider_capacity: int }, ['near']),
        ),
        responses: responses(201, 400, 404),
      },
    },
  },
};
