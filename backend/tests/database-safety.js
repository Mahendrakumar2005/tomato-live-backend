async function assertTestDatabase(pool) {
  const { rows } = await pool.query('SELECT current_database() AS name');
  const name = rows[0]?.name;
  if (!name || name !== 'tomato_live_test') {
    throw new Error(
      'Refusing destructive test setup: connected database is not tomato_live_test',
    );
  }
  return name;
}

module.exports = { assertTestDatabase };
