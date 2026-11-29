import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

const { Pool } = pg
if (!process.env.DATABASE_URL) throw new Error('Set DATABASE_URL in .env')
const pool = new Pool({ connectionString: process.env.DATABASE_URL })
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../db/migrations')

try {
  await pool.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now()
  )`)
  const applied = new Set((await pool.query('SELECT name FROM schema_migrations')).rows.map((row) => row.name))
  const files = (await readdir(root)).filter((file) => file.endsWith('.sql')).sort()
  for (const file of files) {
    if (applied.has(file)) continue
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await client.query(await readFile(path.join(root, file), 'utf8'))
      await client.query('INSERT INTO schema_migrations(name) VALUES ($1)', [file])
      await client.query('COMMIT')
      console.log(`Applied ${file}`)
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  }
} finally {
  await pool.end()
}
