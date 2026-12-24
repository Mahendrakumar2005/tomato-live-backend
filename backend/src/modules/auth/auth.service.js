const bcrypt = require('bcryptjs');
const { pool, withTransaction } = require('../../db/pool');
const { AppError } = require('../../lib/errors');

const publicUser = ({ id, role, name, email }) => ({ id, role, name, email });

/** Create a user plus its role-specific row, using an open transaction. */
async function createUser(client, { role, name, email = null, passwordHash = null, location, capacity }) {
  const { rows } = await client.query(
    'INSERT INTO users (role, name, email, password_hash) VALUES ($1, $2, $3, $4) RETURNING *',
    [role, name, email, passwordHash],
  );
  const user = rows[0];
  if (role === 'restaurant') {
    await client.query('INSERT INTO restaurants (user_id, lat, lng) VALUES ($1, $2, $3)', [
      user.id, location.lat, location.lng,
    ]);
  }
  if (role === 'rider') {
    await client.query('INSERT INTO riders (user_id, capacity) VALUES ($1, $2)', [user.id, capacity ?? 1]);
  }
  return user;
}

async function register({ password, ...input }) {
  const passwordHash = await bcrypt.hash(password, 12);
  try {
    return publicUser(await withTransaction((c) => createUser(c, { ...input, passwordHash })));
  } catch (err) {
    // 23505 = unique violation; relying on it avoids a check-then-insert race.
    if (err.code === '23505') throw new AppError(409, 'EMAIL_TAKEN', 'Email is already registered');
    throw err;
  }
}

// Compared against when the email is unknown, so both cases take similar time.
const DUMMY_HASH = bcrypt.hashSync('no-such-user', 12);

async function login({ email, password }) {
  const { rows } = await pool.query('SELECT * FROM users WHERE email = $1', [email]);
  const user = rows[0];
  const matches = await bcrypt.compare(password, user?.password_hash || DUMMY_HASH);
  if (!user || !matches) throw new AppError(401, 'INVALID_CREDENTIALS', 'Wrong email or password');
  return publicUser(user);
}

async function findById(id) {
  const { rows } = await pool.query('SELECT * FROM users WHERE id = $1', [id]);
  if (!rows[0]) throw new AppError(404, 'NOT_FOUND', 'User not found');
  return publicUser(rows[0]);
}

module.exports = { createUser, register, login, findById };
