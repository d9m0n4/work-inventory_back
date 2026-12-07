import crypto from 'node:crypto'
import express from 'express'
import ExcelJS from 'exceljs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

const { Pool } = pg
const templatesDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../templates')
const app = express()
const pool = new Pool({ connectionString: process.env.DATABASE_URL })
const port = Number(process.env.API_PORT || 3001)
const cookieName = 'tablet_admin_session'
const sessionSecret = process.env.SESSION_SECRET
const adminLogin = process.env.ADMIN_LOGIN
const adminHash = process.env.ADMIN_PASSWORD_HASH
const encryptionKey = Buffer.from(process.env.DATA_ENCRYPTION_KEY || '', 'hex')

if (!process.env.DATABASE_URL || !sessionSecret || !adminLogin || !adminHash) {
  throw new Error('Set DATABASE_URL, SESSION_SECRET, ADMIN_LOGIN and ADMIN_PASSWORD_HASH in .env')
}
if (Buffer.byteLength(sessionSecret) < 32) throw new Error('SESSION_SECRET must be at least 32 bytes')
if (encryptionKey.length !== 32) throw new Error('DATA_ENCRYPTION_KEY must be 32 random bytes in hex')

app.disable('x-powered-by')
app.use(express.json({ limit: '10mb' }))

function sign(value) {
  return crypto.createHmac('sha256', sessionSecret).update(value).digest('base64url')
}

function validPassword(password) {
  const [scheme, salt, expected] = adminHash.split('$')
  if (scheme !== 'scrypt' || !salt || !expected) return false
  const actual = crypto.scryptSync(password, salt, 64).toString('hex')
  const expectedBytes = Buffer.from(expected, 'hex')
  const actualBytes = Buffer.from(actual, 'hex')
  return expectedBytes.length === actualBytes.length && crypto.timingSafeEqual(expectedBytes, actualBytes)
}

function decryptSecret(value) {
  if (!value) return ''
  const buffer = Buffer.from(value)
  const nonce = buffer.subarray(0, 12)
  const tag = buffer.subarray(12, 28)
  const ciphertext = buffer.subarray(28)
  const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey, nonce)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
}

function encryptSecret(value) {
  const nonce = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey, nonce)
  const ciphertext = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()])
  return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext])
}

function requireAdmin(req, res, next) {
  const [payload, signature] = (req.cookies?.[cookieName] || '').split('.')
  const expected = Buffer.from(payload ? sign(payload) : '')
  const supplied = Buffer.from(signature || '')
  if (!payload || !signature || expected.length !== supplied.length || !crypto.timingSafeEqual(expected, supplied)) {
    return res.status(401).json({ error: 'Требуется вход администратора' })
  }
  try {
    const session = JSON.parse(Buffer.from(payload, 'base64url').toString())
    if (session.exp < Date.now() || session.login !== adminLogin) throw new Error('expired')
    req.admin = session.login
    next()
  } catch {
    return res.status(401).json({ error: 'Сессия истекла' })
  }
}

app.use((req, _res, next) => {
  const cookie = req.headers.cookie?.split('; ').find((part) => part.startsWith(`${cookieName}=`))
  req.cookies = Object.fromEntries(cookie ? [[cookieName, decodeURIComponent(cookie.slice(cookieName.length + 1))]] : [])
  next()
})

app.get('/api/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1')
    res.json({ status: 'ok' })
  } catch {
    res.status(503).json({ status: 'database_unavailable' })
  }
})

app.post('/api/login', (req, res) => {
  const { login, password } = req.body || {}
  if (login !== adminLogin || typeof password !== 'string' || !validPassword(password)) {
    return res.status(401).json({ error: 'Неверный логин или пароль' })
  }
  const payload = Buffer.from(JSON.stringify({ login, exp: Date.now() + 8 * 60 * 60 * 1000 })).toString('base64url')
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : ''
  res.setHeader('Set-Cookie', `${cookieName}=${payload}.${sign(payload)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800${secure}`)
  res.json({ login })
})

app.post('/api/logout', (_req, res) => {
  res.setHeader('Set-Cookie', `${cookieName}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`)
  res.status(204).end()
})

app.get('/api/session', requireAdmin, (req, res) => res.json({ login: req.admin }))

const importTemplateFiles = {
  employees: 'import/шаблон-сотрудники.xlsx',
  tablets: 'import/шаблон-планшеты.xlsx',
  keys: 'import/шаблон-vipnet-ключи.xlsx',
}

app.get('/api/templates/import/:kind', requireAdmin, (req, res) => {
  const relativePath = importTemplateFiles[req.params.kind]
  if (!relativePath) return res.status(404).json({ error: 'Шаблон импорта не найден.' })
  const filePath = path.join(templatesDir, relativePath)
  res.download(filePath, path.basename(relativePath), (error) => {
    if (error && !res.headersSent) {
      console.error('Import template download failed:', error.message)
      res.status(404).json({ error: 'Файл шаблона импорта не найден.' })
    }
  })
})

app.post('/api/tablets/:id/movement-document', requireAdmin, async (req, res) => {
  try {
    const result = await pool.query('SELECT inventory_number FROM tablets WHERE id=$1', [req.params.id])
    if (!result.rowCount) return res.status(404).json({ error: 'Планшет не найден.' })
    const inventory = result.rows[0].inventory_number
    if (!inventory) return res.status(409).json({ error: 'Сначала укажите инвентарный номер планшета.' })

    const workbook = new ExcelJS.Workbook()
    await workbook.xlsx.readFile(path.join(templatesDir, 'movement/internal-nfa-transfer.xlsx'))
    const sheet = workbook.getWorksheet('Накладная')
    if (!sheet) throw new Error('В шаблоне не найден лист «Накладная».')

    const now = new Date()
    const timeZone = 'Europe/Kirov'
    const longDate = new Intl.DateTimeFormat('ru-RU', {
      day: 'numeric', month: 'long', year: 'numeric', timeZone,
    }).format(now)
    const shortDate = new Intl.DateTimeFormat('ru-RU', {
      day: '2-digit', month: '2-digit', year: 'numeric', timeZone,
    }).format(now)

    sheet.getCell('N48').value = String(inventory)
    sheet.getCell('A17').value = `от ${longDate}`
    sheet.getCell('AF17').value = shortDate
    sheet.getCell('AF31').value = shortDate
    sheet.getCell('A67').value = longDate

    const buffer = await workbook.xlsx.writeBuffer()
    const safeInventory = String(inventory).replace(/[^\p{L}\p{N}-]/gu, '_')
    const dateForName = new Intl.DateTimeFormat('sv-SE', { timeZone }).format(now)
    res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    res.attachment(`Внутреннее перемещение НФА - ${safeInventory} - ${dateForName}.xlsx`)
    res.send(Buffer.from(buffer))
  } catch (error) {
    console.error('Movement document generation failed:', error.message)
    res.status(500).json({ error: 'Не удалось подготовить документ перемещения.' })
  }
})

app.get('/api/registry', requireAdmin, async (_req, res) => {
  try {
    const [tablets, employees, keys, accounts, changes, tabletPasswords, accountPasswords, keyPasswords] = await Promise.all([
      pool.query(`SELECT t.id, t.brand, t.model, t.serial_number AS serial,
        t.inventory_number AS inventory, d.name AS district,
        CASE lower(btrim(assigned_employee.full_name))
          WHEN 'списан' THEN 'retired' WHEN 'ремонт' THEN 'repair' ELSE t.status END AS status,
        CASE lower(btrim(assigned_employee.full_name))
          WHEN 'списан' THEN 'Списан согласно реестру на 23.12.2025'
          WHEN 'ремонт' THEN 'Отметка «ремонт» в реестре на 23.12.2025'
          ELSE t.retirement_reason END AS status_reason, t.sim,
        a.employee_id AS worker_id, p.secret_ciphertext AS pin_ciphertext,
        kv.id AS key_id, k.name AS key_name, kv.generated_at
        FROM tablets t LEFT JOIN departments d ON d.id = t.department_id
        LEFT JOIN tablet_assignments a ON a.tablet_id = t.id AND a.returned_at IS NULL
        LEFT JOIN employees assigned_employee ON assigned_employee.id = a.employee_id
        LEFT JOIN tablet_password_versions p ON p.tablet_id = t.id AND p.valid_to IS NULL
        LEFT JOIN vipnet_key_assignments ka ON ka.tablet_id = t.id AND ka.returned_at IS NULL
        LEFT JOIN vipnet_key_versions kv ON kv.id = ka.key_version_id
        LEFT JOIN vipnet_keys k ON k.id = kv.key_id
        ORDER BY t.inventory_number NULLS LAST`),
      pool.query(`SELECT e.id, e.full_name AS name, e.position AS role, d.name AS district,
        p.status AS employment_status, a.tablet_id,
        CASE WHEN a.tablet_id IS NULL AND p.status='dismissed' THEN previous.tablet_id END AS previous_tablet_id
        FROM employees e JOIN employee_employment_periods p ON p.employee_id=e.id AND p.valid_to IS NULL
        LEFT JOIN departments d ON d.id = e.department_id
        LEFT JOIN tablet_assignments a ON a.employee_id = e.id AND a.returned_at IS NULL
        LEFT JOIN LATERAL (SELECT tablet_id FROM tablet_assignments WHERE employee_id=e.id ORDER BY assigned_at DESC LIMIT 1) previous ON true
        WHERE NOT (d.name = 'Яранск' AND lower(btrim(e.full_name)) IN ('списан', 'ремонт'))
        ORDER BY e.full_name`),
      pool.query(`SELECT kv.id, k.name, kv.generated_at, kv.valid_until, kv.status,kv.source_file,kv.source_file_mtime,
        COALESCE(c.secret_ciphertext,kv.secret_ciphertext) AS secret_ciphertext,
        ka.tablet_id FROM vipnet_key_versions kv JOIN vipnet_keys k ON k.id = kv.key_id
        LEFT JOIN vipnet_key_credential_versions c ON c.key_version_id=kv.id AND c.valid_to IS NULL
        LEFT JOIN vipnet_key_assignments ka ON ka.key_version_id = kv.id AND ka.returned_at IS NULL
        ORDER BY k.name, kv.generated_at DESC`),
      pool.query(`SELECT DISTINCT ON (a.employee_id,a.system) a.employee_id, a.system, a.closed_at, c.login,
        c.secret_ciphertext AS password_ciphertext FROM employee_accounts a
        LEFT JOIN LATERAL (SELECT login,secret_ciphertext FROM account_credential_versions
          WHERE account_id=a.id ORDER BY valid_from DESC LIMIT 1) c ON true
        ORDER BY a.employee_id,a.system,(a.closed_at IS NULL) DESC,a.closed_at DESC NULLS FIRST,a.created_at DESC`),
      pool.query(`SELECT id, entity_type, action, changed_at, changes FROM audit_log
        ORDER BY changed_at DESC LIMIT 100`),
      pool.query(`SELECT id,tablet_id AS entity_id,'Пароль планшета' AS label,secret_ciphertext,changed_at
        FROM tablet_password_versions WHERE valid_to IS NOT NULL`),
      pool.query(`SELECT c.id,a.employee_id AS entity_id,a.system,c.login,c.secret_ciphertext, c.changed_at
        FROM account_credential_versions c JOIN employee_accounts a ON a.id=c.account_id WHERE c.valid_to IS NOT NULL`),
      pool.query(`SELECT c.id,c.key_version_id AS entity_id,'Пароль VipNet' AS label,c.secret_ciphertext,c.changed_at
        FROM vipnet_key_credential_versions c WHERE c.valid_to IS NOT NULL`),
    ])
    res.json({
      tablets: tablets.rows.map((row) => ({ ...row, pin: decryptSecret(row.pin_ciphertext) })),
      employees: employees.rows,
      keys: keys.rows.map((row) => ({ ...row, password: decryptSecret(row.secret_ciphertext) })),
      accounts: accounts.rows.map((row) => ({ ...row, password: decryptSecret(row.password_ciphertext), closed: Boolean(row.closed_at) })),
      changes: changes.rows,
      passwordHistory: [
        ...tabletPasswords.rows.map((row) => ({ id: row.id, entityId: row.entity_id, label: row.label, previous: decryptSecret(row.secret_ciphertext), date: row.changed_at })),
        ...accountPasswords.rows.map((row) => ({ id: row.id, entityId: `${row.entity_id}:${row.system === 'EAIS' ? 'ЕАИС' : 'ЕИСДУ'}`, label: `Пароль ${row.system === 'EAIS' ? 'ЕАИС' : 'ЕИСДУ'}${row.login ? ` · ${row.login}` : ''}`, previous: decryptSecret(row.secret_ciphertext), date: row.changed_at })),
        ...keyPasswords.rows.map((row) => ({ id: row.id, entityId: row.entity_id, label: row.label, previous: decryptSecret(row.secret_ciphertext), date: row.changed_at })),
      ].sort((a,b) => new Date(b.date).getTime() - new Date(a.date).getTime()),
    })
  } catch (error) {
    console.error('Registry query failed:', error.message)
    res.status(500).json({ error: 'Не удалось загрузить реестр' })
  }
})

app.put('/api/tablets/:id', requireAdmin, async (req, res) => {
  const fields = ['brand', 'model', 'serial', 'inventory', 'district', 'sim', 'status', 'statusReason']
  const input = Object.fromEntries(fields.map((field) => [field, req.body?.[field] ?? '']))
  if (fields.some((field) => typeof input[field] !== 'string')) {
    return res.status(400).json({ error: 'Переданы некорректные сведения о планшете' })
  }
  const statusByLabel = {
    Используется: 'in_use', 'В резерве': 'reserve', 'Требует внимания': 'attention',
    'В ремонте': 'repair', Неисправен: 'broken', Списан: 'retired',
  }
  const nextStatus = statusByLabel[input.status]
  if (!nextStatus) return res.status(400).json({ error: 'Неизвестное состояние планшета' })
  if (nextStatus === 'retired' && !input.statusReason.trim()) {
    return res.status(400).json({ error: 'Укажите причину списания' })
  }
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const previous = await client.query('SELECT * FROM tablets WHERE id=$1 FOR UPDATE', [req.params.id])
    if (!previous.rowCount) {
      await client.query('ROLLBACK')
      return res.status(404).json({ error: 'Планшет не найден' })
    }
    const old = previous.rows[0]
    if (old.status === 'retired' && nextStatus !== 'retired') {
      await client.query('ROLLBACK')
      return res.status(409).json({ error: 'Списанный планшет нельзя вернуть в действующий реестр' })
    }
    const department = await client.query('SELECT id FROM departments WHERE name=$1', [input.district])
    if (!department.rowCount) {
      await client.query('ROLLBACK')
      return res.status(400).json({ error: 'Неизвестное подразделение' })
    }
    const activeAssignment = await client.query('SELECT id FROM tablet_assignments WHERE tablet_id=$1 AND returned_at IS NULL FOR UPDATE', [req.params.id])
    if (nextStatus === 'in_use' && !activeAssignment.rowCount) {
      await client.query('ROLLBACK')
      return res.status(409).json({ error: 'Сначала назначьте планшет сотруднику' })
    }
    const statusChanged = old.status !== nextStatus
    const eventAt = (await client.query('SELECT clock_timestamp() AS at')).rows[0].at
    if (statusChanged && ['reserve','repair','broken','retired'].includes(nextStatus)) {
      const note = `Планшет снят с выдачи: ${input.status}${input.statusReason.trim() ? ` — ${input.statusReason.trim()}` : ''}`
      await client.query(`UPDATE tablet_assignments SET returned_at=$2,note=$3 WHERE tablet_id=$1 AND returned_at IS NULL`, [req.params.id,eventAt,note])
      await client.query(`UPDATE vipnet_key_versions SET status='available' WHERE id IN
        (SELECT key_version_id FROM vipnet_key_assignments WHERE tablet_id=$1 AND returned_at IS NULL)`, [req.params.id])
      await client.query(`UPDATE vipnet_key_assignments SET returned_at=$2,note=$3 WHERE tablet_id=$1 AND returned_at IS NULL`, [req.params.id,eventAt,note])
    }
    if (statusChanged) {
      await client.query(`UPDATE tablet_status_history SET valid_to=$2 WHERE tablet_id=$1 AND valid_to IS NULL`, [req.params.id,eventAt])
      await client.query(`INSERT INTO tablet_status_history(tablet_id,status,valid_from,reason) VALUES ($1,$2,$3,NULLIF($4,''))`, [req.params.id,nextStatus,eventAt,input.statusReason.trim()])
    }
    const result = await client.query(`UPDATE tablets SET brand=$2, model=$3, serial_number=NULLIF($4,''),
      inventory_number=NULLIF($5,''), department_id=$6, sim=NULLIF($7,''), status=$8,
      retired_at=CASE WHEN $8='retired' THEN COALESCE(retired_at,$10) ELSE NULL END,
      retirement_reason=CASE WHEN $8='retired' THEN COALESCE(NULLIF($9,''),retirement_reason) ELSE NULL END, updated_at=now()
      WHERE id=$1 RETURNING id,brand,model,serial_number AS serial,inventory_number AS inventory,sim,status`,
    [req.params.id,input.brand,input.model,input.serial,input.inventory,department.rows[0].id,input.sim,nextStatus,input.statusReason.trim(),eventAt])
    if (old.department_id !== department.rows[0].id) {
      await client.query(`UPDATE employees e SET department_id=$2,updated_at=now()
        FROM tablet_assignments a
        WHERE a.tablet_id=$1 AND a.returned_at IS NULL AND a.employee_id=e.id
          AND e.department_id IS DISTINCT FROM $2`, [req.params.id,department.rows[0].id])
    }
    const changes = {}
    const pairs = [['brand',old.brand,input.brand],['model',old.model,input.model],['serial_number',old.serial_number,input.serial || null],['inventory_number',old.inventory_number,input.inventory || null],['department_id',old.department_id,department.rows[0].id],['sim',old.sim,input.sim || null],['status',old.status,nextStatus]]
    for (const [name,before,after] of pairs) if (before !== after) changes[name] = { old: before, new: after }
    if (Object.keys(changes).length) {
      const actor = await client.query('SELECT id FROM app_users WHERE login=$1', [req.admin])
      await client.query(`INSERT INTO audit_log(entity_type,entity_id,action,actor_id,changes)
        VALUES ('tablet',$1,'updated',$2,$3::jsonb)`, [req.params.id,actor.rows[0]?.id || null,JSON.stringify(changes)])
    }
    await client.query('COMMIT')
    res.json(result.rows[0])
  } catch (error) {
    await client.query('ROLLBACK')
    if (error.code === '23505') return res.status(409).json({ error: 'Такой серийный или инвентарный номер уже используется' })
    console.error('Tablet update failed:', error.message)
    res.status(500).json({ error: 'Не удалось сохранить планшет' })
  } finally {
    client.release()
  }
})

app.put('/api/tablets/:id/assignment', requireAdmin, async (req, res) => {
  const employeeId = req.body?.employeeId || null
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const tabletResult = await client.query('SELECT * FROM tablets WHERE id=$1 FOR UPDATE', [req.params.id])
    if (!tabletResult.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Планшет не найден' }) }
    const tablet = tabletResult.rows[0]
    if (['retired','repair','broken'].includes(tablet.status)) {
      await client.query('ROLLBACK')
      return res.status(409).json({ error: 'Сначала верните планшет из ремонта в резерв' })
    }
    const current = await client.query('SELECT id,employee_id FROM tablet_assignments WHERE tablet_id=$1 AND returned_at IS NULL FOR UPDATE', [req.params.id])
    const actor = await client.query('SELECT id FROM app_users WHERE login=$1', [req.admin])
    const actorId = actor.rows[0]?.id || null
    const at = (await client.query('SELECT clock_timestamp() AS at')).rows[0].at
    if (!employeeId) {
      if (current.rowCount) await client.query('UPDATE tablet_assignments SET returned_at=$2,note=$3 WHERE id=$1', [current.rows[0].id,at,'Планшет возвращён в резерв'])
      await client.query(`UPDATE vipnet_key_versions SET status='available' WHERE id IN
        (SELECT key_version_id FROM vipnet_key_assignments WHERE tablet_id=$1 AND returned_at IS NULL)`, [req.params.id])
      await client.query('UPDATE vipnet_key_assignments SET returned_at=$2,note=$3 WHERE tablet_id=$1 AND returned_at IS NULL', [req.params.id,at,'Планшет возвращён в резерв'])
      const key = await client.query('UPDATE tablets SET status=\'reserve\',updated_at=now() WHERE id=$1 RETURNING status', [req.params.id])
      await client.query('UPDATE tablet_status_history SET valid_to=$2 WHERE tablet_id=$1 AND valid_to IS NULL', [req.params.id,at])
      await client.query(`INSERT INTO tablet_status_history(tablet_id,status,valid_from,reason) VALUES ($1,'reserve',$2,'Возвращён в резерв')`, [req.params.id,at])
      await client.query(`INSERT INTO audit_log(entity_type,entity_id,action,actor_id,changes)
        VALUES ('tablet',$1,'returned',$2,'{"status":"reserve"}'::jsonb)`, [req.params.id,actorId])
      await client.query('COMMIT')
      return res.json({ status: key.rows[0].status, employeeId: null })
    }
    const employee = await client.query(`SELECT e.id,e.department_id,p.status FROM employees e
      JOIN employee_employment_periods p ON p.employee_id=e.id AND p.valid_to IS NULL
      WHERE e.id=$1 FOR UPDATE`, [employeeId])
    if (!employee.rowCount || employee.rows[0].status !== 'active') {
      await client.query('ROLLBACK')
      return res.status(409).json({ error: 'Сотрудник не найден или уволен' })
    }
    const other = await client.query('SELECT tablet_id FROM tablet_assignments WHERE employee_id=$1 AND returned_at IS NULL AND tablet_id<>$2 FOR UPDATE', [employeeId,req.params.id])
    if (other.rowCount) {
      await client.query('ROLLBACK')
      return res.status(409).json({ error: 'У сотрудника уже есть назначенный планшет' })
    }
    if (current.rowCount) await client.query('UPDATE tablet_assignments SET returned_at=$2,note=$3 WHERE id=$1', [current.rows[0].id,at,'Передан другому пользователю'])
    await client.query('INSERT INTO tablet_assignments(tablet_id,employee_id,assigned_at,note) VALUES ($1,$2,$3,$4)', [req.params.id,employeeId,at,'Выдан из карточки планшета'])
    await client.query(`UPDATE tablets SET status='in_use',department_id=$2,updated_at=now() WHERE id=$1`, [req.params.id,employee.rows[0].department_id])
    await client.query('UPDATE tablet_status_history SET valid_to=$2 WHERE tablet_id=$1 AND valid_to IS NULL', [req.params.id,at])
    await client.query(`INSERT INTO tablet_status_history(tablet_id,status,valid_from,reason) VALUES ($1,'in_use',$2,'Выдан сотруднику')`, [req.params.id,at])
    await client.query(`INSERT INTO audit_log(entity_type,entity_id,action,actor_id,changes)
      VALUES ('tablet',$1,'assigned',$2,$3::jsonb)`, [req.params.id,actorId,JSON.stringify({employee_id:employeeId})])
    await client.query('COMMIT')
    res.json({ status: 'in_use', employeeId })
  } catch (error) {
    await client.query('ROLLBACK')
    console.error('Tablet assignment failed:', error.message)
    res.status(500).json({ error: 'Не удалось изменить назначение планшета' })
  } finally { client.release() }
})

app.put('/api/tablets/:id/password', requireAdmin, async (req, res) => {
  const password = typeof req.body?.password === 'string' ? req.body.password.trim() : ''
  if (!password) return res.status(400).json({ error: 'Пароль не может быть пустым.' })
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const tablet = await client.query('SELECT id FROM tablets WHERE id=$1 FOR UPDATE', [req.params.id])
    if (!tablet.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Планшет не найден.' }) }
    const current = await client.query('SELECT id,secret_ciphertext FROM tablet_password_versions WHERE tablet_id=$1 AND valid_to IS NULL FOR UPDATE', [req.params.id])
    if (current.rowCount && decryptSecret(current.rows[0].secret_ciphertext) === password) {
      await client.query('COMMIT')
      return res.json({ changed: false })
    }
    const at = (await client.query('SELECT clock_timestamp() AS at')).rows[0].at
    if (current.rowCount) await client.query('UPDATE tablet_password_versions SET valid_to=$2 WHERE id=$1', [current.rows[0].id,at])
    await client.query(`INSERT INTO tablet_password_versions(tablet_id,secret_ciphertext,encryption_key_id,valid_from,changed_at)
      VALUES ($1,$2,$3,$4,$4)`, [req.params.id,encryptSecret(password),process.env.DATA_ENCRYPTION_KEY_ID || 'primary',at])
    const actor = await client.query('SELECT id FROM app_users WHERE login=$1', [req.admin])
    await client.query(`INSERT INTO audit_log(entity_type,entity_id,action,actor_id,changes)
      VALUES ('tablet',$1,'updated',$2,'{"password_changed":true}'::jsonb)`, [req.params.id,actor.rows[0]?.id || null])
    await client.query('COMMIT')
    res.json({ changed: true })
  } catch (error) {
    await client.query('ROLLBACK')
    console.error('Tablet password update failed:', error.message)
    res.status(500).json({ error: 'Не удалось сохранить пароль планшета.' })
  } finally { client.release() }
})

app.put('/api/employees/:id', requireAdmin, async (req, res) => {
  const { name, role, district, accounts, accountCloseReason } = req.body || {}
  if ([name,role,district].some((value) => typeof value !== 'string' || !value.trim()) || !Array.isArray(accounts)) {
    return res.status(400).json({ error: 'Заполните ФИО, должность, подразделение и список учётных записей.' })
  }
  if (!['Соцработник','Помощник по уходу'].includes(role.trim())) return res.status(400).json({ error: 'Неизвестная должность.' })
  if (!['Яранск','Кикнур','Санчурск','Тужа'].includes(district.trim())) return res.status(400).json({ error: 'Неизвестное подразделение.' })
  if (accounts.some((account) => !account || !['ЕАИС','ЕИСДУ'].includes(account.system) || typeof account.login !== 'string' || typeof account.password !== 'string')) {
    return res.status(400).json({ error: 'Проверьте логины и пароли учётных записей.' })
  }
  const inputAccounts = new Map(accounts.map((account) => [account.system, { login: account.login.trim(), password: account.password.trim() }]))
  if ([...inputAccounts.values()].some((account) => Boolean(account.login) !== Boolean(account.password))) {
    return res.status(400).json({ error: 'Для учётной записи заполните и логин, и пароль.' })
  }
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const previous = await client.query(`SELECT e.*,p.status AS employment_status FROM employees e
      JOIN employee_employment_periods p ON p.employee_id=e.id AND p.valid_to IS NULL WHERE e.id=$1 FOR UPDATE`, [req.params.id])
    if (!previous.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Сотрудник не найден.' }) }
    if (previous.rows[0].employment_status !== 'active') { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Сотрудник в архиве; его карточка доступна только для просмотра.' }) }
    const department = await client.query('SELECT id FROM departments WHERE name=$1', [district.trim()])
    if (!department.rowCount) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Подразделение не найдено.' }) }
    const at = (await client.query('SELECT clock_timestamp() AS at')).rows[0].at
    const old = previous.rows[0]
    await client.query('UPDATE employees SET full_name=$2,position=$3,department_id=$4,updated_at=now() WHERE id=$1', [req.params.id,name.trim(),role.trim(),department.rows[0].id])
    await client.query('UPDATE tablets SET department_id=$2,updated_at=now() WHERE id IN (SELECT tablet_id FROM tablet_assignments WHERE employee_id=$1 AND returned_at IS NULL)', [req.params.id,department.rows[0].id])
    const existing = await client.query(`SELECT a.id,a.system,a.closed_at,c.login,c.secret_ciphertext,c.id AS credential_id
      FROM employee_accounts a LEFT JOIN account_credential_versions c ON c.account_id=a.id AND c.valid_to IS NULL
      WHERE a.employee_id=$1 ORDER BY a.system, a.closed_at DESC NULLS FIRST, a.created_at DESC FOR UPDATE OF a`, [req.params.id])
    const existingBySystem = new Map()
    for (const row of existing.rows) if (!existingBySystem.has(row.system)) existingBySystem.set(row.system,row)
    const systemCodes = { ЕАИС: 'EAIS', ЕИСДУ: 'EISDU' }
    const changedSystems = []
    for (const system of ['ЕАИС','ЕИСДУ']) {
      const desired = inputAccounts.get(system) || { login: '', password: '' }
      const current = existingBySystem.get(systemCodes[system])
      const hasDesired = Boolean(desired.login && desired.password)
      if (!hasDesired) {
        if (current && !current.closed_at) {
          if (current.credential_id) await client.query('UPDATE account_credential_versions SET valid_to=$2 WHERE id=$1', [current.credential_id,at])
          await client.query('UPDATE employee_accounts SET closed_at=$2,close_reason=$3,updated_at=now() WHERE id=$1', [current.id,at,typeof accountCloseReason === 'string' && accountCloseReason.trim() ? accountCloseReason.trim() : 'Учётная запись удалена администратором'])
          changedSystems.push(system)
        }
        continue
      }
      let accountId = current?.id || null
      const samePassword = current?.secret_ciphertext ? decryptSecret(current.secret_ciphertext) === desired.password : false
      if (current && !current.closed_at && current.login === desired.login && samePassword) continue
      if (current && !current.closed_at && current.credential_id) await client.query('UPDATE account_credential_versions SET valid_to=$2 WHERE id=$1', [current.credential_id,at])
      if (!accountId) {
        const inserted = await client.query('INSERT INTO employee_accounts(employee_id,system) VALUES ($1,$2) RETURNING id', [req.params.id,systemCodes[system]])
        accountId = inserted.rows[0].id
      }
      if (current?.closed_at) await client.query('UPDATE employee_accounts SET closed_at=NULL,close_reason=NULL,updated_at=now() WHERE id=$1', [accountId])
      await client.query(`INSERT INTO account_credential_versions(account_id,login,secret_ciphertext,encryption_key_id,valid_from,changed_at)
        VALUES ($1,$2,$3,$4,$5,$5)`, [accountId,desired.login,encryptSecret(desired.password),process.env.DATA_ENCRYPTION_KEY_ID || 'primary',at])
      changedSystems.push(system)
    }
    const changes = {}
    for (const [field,before,after] of [['full_name',old.full_name,name.trim()],['position',old.position,role.trim()],['department_id',old.department_id,department.rows[0].id]]) {
      if (before !== after) changes[field] = { old: before, new: after }
    }
    if (changedSystems.length) changes.accounts = changedSystems
    if (Object.keys(changes).length) {
      const actor = await client.query('SELECT id FROM app_users WHERE login=$1', [req.admin])
      await client.query(`INSERT INTO audit_log(entity_type,entity_id,action,actor_id,changes)
        VALUES ('employee',$1,'updated',$2,$3::jsonb)`, [req.params.id,actor.rows[0]?.id || null,JSON.stringify(changes)])
    }
    await client.query('COMMIT')
    res.json({ saved: true })
  } catch (error) {
    await client.query('ROLLBACK')
    console.error('Employee update failed:', error.message)
    res.status(500).json({ error: 'Не удалось сохранить карточку сотрудника.' })
  } finally { client.release() }
})

app.post('/api/employees/:id/dismiss', requireAdmin, async (req, res) => {
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : ''
  if (!reason) return res.status(400).json({ error: 'Укажите причину удаления сотрудника из активного списка.' })
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const employee = await client.query(`SELECT e.id,p.status FROM employees e
      JOIN employee_employment_periods p ON p.employee_id=e.id AND p.valid_to IS NULL WHERE e.id=$1 FOR UPDATE`, [req.params.id])
    if (!employee.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Сотрудник не найден.' }) }
    if (employee.rows[0].status !== 'active') { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Сотрудник уже находится в архиве.' }) }
    const at = (await client.query('SELECT clock_timestamp() AS at')).rows[0].at
    const assignment = await client.query('SELECT tablet_id FROM tablet_assignments WHERE employee_id=$1 AND returned_at IS NULL FOR UPDATE', [req.params.id])
    if (assignment.rowCount) {
      const tabletId = assignment.rows[0].tablet_id
      await client.query('UPDATE tablet_assignments SET returned_at=$2,note=$3 WHERE employee_id=$1 AND returned_at IS NULL', [req.params.id,at,`Сотрудник уволен: ${reason}`])
      await client.query(`UPDATE vipnet_key_versions SET status='available' WHERE id IN
        (SELECT key_version_id FROM vipnet_key_assignments WHERE tablet_id=$1 AND returned_at IS NULL)`, [tabletId])
      await client.query('UPDATE vipnet_key_assignments SET returned_at=$2,note=$3 WHERE tablet_id=$1 AND returned_at IS NULL', [tabletId,at,'Планшет сотрудника возвращён в резерв'])
      await client.query(`UPDATE tablets SET status='reserve',updated_at=now() WHERE id=$1 AND status<>'retired'`, [tabletId])
      await client.query('UPDATE tablet_status_history SET valid_to=$2 WHERE tablet_id=$1 AND valid_to IS NULL', [tabletId,at])
      await client.query(`INSERT INTO tablet_status_history(tablet_id,status,valid_from,reason) VALUES ($1,'reserve',$2,'Сотрудник уволен; возвращён в резерв')`, [tabletId,at])
    }
    await client.query(`UPDATE account_credential_versions SET valid_to=$2 WHERE account_id IN
      (SELECT id FROM employee_accounts WHERE employee_id=$1 AND closed_at IS NULL) AND valid_to IS NULL`, [req.params.id,at])
    await client.query(`UPDATE employee_accounts SET closed_at=$2,close_reason=$3,updated_at=now()
      WHERE employee_id=$1 AND closed_at IS NULL`, [req.params.id,at,reason])
    await client.query('UPDATE employee_employment_periods SET valid_to=$2 WHERE employee_id=$1 AND valid_to IS NULL', [req.params.id,at])
    await client.query(`INSERT INTO employee_employment_periods(employee_id,status,valid_from,reason)
      VALUES ($1,'dismissed',$2,$3)`, [req.params.id,at,reason])
    const actor = await client.query('SELECT id FROM app_users WHERE login=$1', [req.admin])
    await client.query(`INSERT INTO audit_log(entity_type,entity_id,action,actor_id,changes)
      VALUES ('employee',$1,'updated',$2,$3::jsonb)`, [req.params.id,actor.rows[0]?.id || null,JSON.stringify({employment_status:'dismissed',reason})])
    await client.query('COMMIT')
    res.json({ dismissed: true, tabletId: assignment.rows[0]?.tablet_id || null })
  } catch (error) {
    await client.query('ROLLBACK')
    console.error('Employee archive failed:', error.message)
    res.status(500).json({ error: 'Не удалось архивировать сотрудника.' })
  } finally { client.release() }
})

app.put('/api/keys/:id', requireAdmin, async (req, res) => {
  const { name, generatedAt, validUntil = '', password } = req.body || {}
  if ([name,generatedAt,password].some((value) => typeof value !== 'string') || typeof validUntil !== 'string' || !name.trim() || !password.trim()) {
    return res.status(400).json({ error: 'Заполните название, дату выпуска и пароль ключа.' })
  }
  const datePattern = /^\d{4}-\d{2}-\d{2}$/
  if (!datePattern.test(generatedAt) || (validUntil && !datePattern.test(validUntil))) return res.status(400).json({ error: 'Укажите даты в формате ГГГГ-ММ-ДД.' })
  const generatedTime = Date.parse(`${generatedAt}T00:00:00Z`)
  const validUntilTime = validUntil ? Date.parse(`${validUntil}T00:00:00Z`) : null
  if (Number.isNaN(generatedTime) || new Date(generatedTime).toISOString().slice(0,10) !== generatedAt ||
    (validUntil && (Number.isNaN(validUntilTime) || new Date(validUntilTime).toISOString().slice(0,10) !== validUntil || validUntil <= generatedAt))) {
    return res.status(400).json({ error: 'Проверьте даты выпуска и окончания действия ключа.' })
  }
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const current = await client.query(`SELECT kv.*,k.name,c.secret_ciphertext AS current_secret
      FROM vipnet_key_versions kv JOIN vipnet_keys k ON k.id=kv.key_id
      LEFT JOIN vipnet_key_credential_versions c ON c.key_version_id=kv.id AND c.valid_to IS NULL
      WHERE kv.id=$1 FOR UPDATE OF kv,k`, [req.params.id])
    if (!current.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Версия VipNet-ключа не найдена.' }) }
    if (current.rows[0].status === 'retired') { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Архивную версию нельзя редактировать.' }) }
    const old = current.rows[0]
    const passwordChanged = decryptSecret(old.current_secret || old.secret_ciphertext) !== password.trim()
    const duplicate = await client.query('SELECT 1 FROM vipnet_key_versions WHERE key_id=$1 AND generated_at::date=$2::date AND id<>$3', [old.key_id,generatedAt,req.params.id])
    if (duplicate.rowCount) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'У этого ключа уже есть версия с такой датой выпуска.' }) }
    const at = (await client.query('SELECT clock_timestamp() AS at')).rows[0].at
    await client.query('UPDATE vipnet_keys SET name=$2 WHERE id=$1', [old.key_id,name.trim()])
    await client.query('UPDATE vipnet_key_versions SET generated_at=$2::date,valid_until=NULLIF($3,\'\')::date WHERE id=$1', [req.params.id,generatedAt,validUntil])
    if (passwordChanged) {
      await client.query('UPDATE vipnet_key_credential_versions SET valid_to=$2 WHERE key_version_id=$1 AND valid_to IS NULL', [req.params.id,at])
      await client.query(`INSERT INTO vipnet_key_credential_versions(key_version_id,secret_ciphertext,encryption_key_id,valid_from,changed_at)
        VALUES ($1,$2,$3,$4,$4)`, [req.params.id,encryptSecret(password.trim()),process.env.DATA_ENCRYPTION_KEY_ID || 'primary',at])
      await client.query('UPDATE vipnet_key_versions SET secret_ciphertext=$2,encryption_key_id=$3 WHERE id=$1', [req.params.id,encryptSecret(password.trim()),process.env.DATA_ENCRYPTION_KEY_ID || 'primary'])
    }
    const actor = await client.query('SELECT id FROM app_users WHERE login=$1', [req.admin])
    await client.query(`INSERT INTO audit_log(entity_type,entity_id,action,actor_id,changes)
      VALUES ('vipnet_key',$1,'updated',$2,$3::jsonb)`, [req.params.id,actor.rows[0]?.id || null,JSON.stringify({name:{old:old.name,new:name.trim()},generated_at:{old:old.generated_at,new:generatedAt},valid_until:{old:old.valid_until,new:validUntil || null},password_changed:passwordChanged})])
    await client.query('COMMIT')
    res.json({ saved: true })
  } catch (error) {
    await client.query('ROLLBACK')
    if (error.code === '23505') return res.status(409).json({ error: 'Такое название ключа уже используется.' })
    console.error('VipNet key update failed:', error.message)
    res.status(500).json({ error: 'Не удалось сохранить версию VipNet-ключа.' })
  } finally { client.release() }
})

app.delete('/api/keys/:id', requireAdmin, async (req, res) => {
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : ''
  if (!reason) return res.status(400).json({ error: 'Укажите причину архивации версии ключа.' })
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const version = await client.query('SELECT id,status FROM vipnet_key_versions WHERE id=$1 FOR UPDATE', [req.params.id])
    if (!version.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Версия VipNet-ключа не найдена.' }) }
    if (version.rows[0].status === 'retired') { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Версия уже находится в архиве.' }) }
    const at = (await client.query('SELECT clock_timestamp() AS at')).rows[0].at
    const assignment = await client.query('SELECT tablet_id FROM vipnet_key_assignments WHERE key_version_id=$1 AND returned_at IS NULL FOR UPDATE', [req.params.id])
    if (assignment.rowCount) {
      await client.query('UPDATE vipnet_key_assignments SET returned_at=$2,note=$3 WHERE key_version_id=$1 AND returned_at IS NULL', [req.params.id,at,`Ключ архивирован: ${reason}`])
    }
    await client.query('UPDATE vipnet_key_credential_versions SET valid_to=$2 WHERE key_version_id=$1 AND valid_to IS NULL', [req.params.id,at])
    await client.query("UPDATE vipnet_key_versions SET status='retired' WHERE id=$1", [req.params.id])
    const actor = await client.query('SELECT id FROM app_users WHERE login=$1', [req.admin])
    await client.query(`INSERT INTO audit_log(entity_type,entity_id,action,actor_id,changes)
      VALUES ('vipnet_key',$1,'updated',$2,$3::jsonb)`, [req.params.id,actor.rows[0]?.id || null,JSON.stringify({status:'retired',reason})])
    await client.query('COMMIT')
    res.json({ archived: true })
  } catch (error) {
    await client.query('ROLLBACK')
    console.error('VipNet key archive failed:', error.message)
    res.status(500).json({ error: 'Не удалось архивировать версию VipNet-ключа.' })
  } finally { client.release() }
})

app.put('/api/tablets/:id/key-assignment', requireAdmin, async (req, res) => {
  const keyVersionId = typeof req.body?.keyVersionId === 'string' ? req.body.keyVersionId : ''
  const oldStatusMap = { Свободен: 'available', Неисправен: 'defective', Заменён: 'retired' }
  const oldStatus = oldStatusMap[req.body?.oldStatus]
  if (!keyVersionId || !oldStatus) return res.status(400).json({ error: 'Выберите ключ и состояние прежней версии.' })
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const tablet = await client.query('SELECT id,status FROM tablets WHERE id=$1 FOR UPDATE', [req.params.id])
    if (!tablet.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Планшет не найден.' }) }
    if (['repair','broken','retired'].includes(tablet.rows[0].status)) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Нельзя назначить ключ планшету в этом состоянии.' }) }
    const next = await client.query('SELECT id,status FROM vipnet_key_versions WHERE id=$1 FOR UPDATE', [keyVersionId])
    if (!next.rowCount || next.rows[0].status !== 'available') { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Выбранная версия ключа уже недоступна.' }) }
    const current = await client.query('SELECT id,key_version_id FROM vipnet_key_assignments WHERE tablet_id=$1 AND returned_at IS NULL FOR UPDATE', [req.params.id])
    const at = (await client.query('SELECT clock_timestamp() AS at')).rows[0].at
    if (current.rowCount) {
      await client.query('UPDATE vipnet_key_assignments SET returned_at=$2,note=$3 WHERE id=$1', [current.rows[0].id,at,'VipNet-ключ заменён'])
      await client.query('UPDATE vipnet_key_versions SET status=$2 WHERE id=$1', [current.rows[0].key_version_id,oldStatus])
    }
    await client.query('INSERT INTO vipnet_key_assignments(key_version_id,tablet_id,assigned_at,note) VALUES ($1,$2,$3,$4)', [keyVersionId,req.params.id,at,'Ключ назначен при замене'])
    const actor = await client.query('SELECT id FROM app_users WHERE login=$1', [req.admin])
    await client.query(`INSERT INTO audit_log(entity_type,entity_id,action,actor_id,changes)
      VALUES ('tablet',$1,'updated',$2,$3::jsonb)`, [req.params.id,actor.rows[0]?.id || null,JSON.stringify({vipnet_key_version:keyVersionId})])
    await client.query('COMMIT')
    res.json({ replaced: true })
  } catch (error) {
    await client.query('ROLLBACK')
    if (error.code === '23505') return res.status(409).json({ error: 'Этот ключ уже назначен другому планшету.' })
    console.error('VipNet key assignment failed:', error.message)
    res.status(500).json({ error: 'Не удалось заменить VipNet-ключ.' })
  } finally { client.release() }
})

app.post('/api/import', requireAdmin, async (req, res) => {
  const { kind, rows } = req.body || {}
  if (!['employees', 'tablets', 'keys'].includes(kind) || !Array.isArray(rows) || !rows.length || rows.length > 500) {
    return res.status(400).json({ error: 'Укажите тип данных и от 1 до 500 строк.' })
  }
  if (rows.some((row) => !row || typeof row !== 'object' || Array.isArray(row) || Object.values(row).some((value) => typeof value !== 'string'))) {
    return res.status(400).json({ error: 'Строки файла имеют неверный формат.' })
  }

  const departments = new Set(['Яранск', 'Кикнур', 'Санчурск', 'Тужа'])
  const statusByLabel = {
    'В резерве': 'reserve',
    'Требует внимания': 'attention',
    'В ремонте': 'repair',
    Неисправен: 'broken',
    Списан: 'retired',
  }
  const failRow = (index, message, status = 400) => {
    const error = new Error(`Строка ${index + 2}: ${message}`)
    error.status = status
    throw error
  }
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const actor = await client.query('SELECT id FROM app_users WHERE login=$1', [req.admin])
    const actorId = actor.rows[0]?.id || null
    for (let index = 0; index < rows.length; index += 1) {
      const row = Object.fromEntries(Object.entries(rows[index]).map(([key, value]) => [key, value.trim()]))
      if (kind === 'employees') {
        const name = row['ФИО*'] || ''
        const district = row['Подразделение*'] || ''
        const role = row['Должность'] || 'Соцработник'
        if (!name || !district) failRow(index, 'заполните ФИО и подразделение.')
        if (['списан', 'ремонт'].includes(name.toLocaleLowerCase('ru').replaceAll('ё', 'е').trim())) {
          failRow(index, `«${name}» — состояние планшета, а не ФИО сотрудника.`)
        }
        if (!departments.has(district)) failRow(index, `неизвестное подразделение «${district}».`)
        if (!['Соцработник', 'Помощник по уходу'].includes(role)) failRow(index, `неизвестная должность «${role}».`)
        const accountPairs = [
          { system: 'EAIS', login: row['Логин ЕАИС'] || '', password: row['Пароль ЕАИС'] || '', label: 'ЕАИС' },
          { system: 'EISDU', login: row['Логин ЕИСДУ'] || '', password: row['Пароль ЕИСДУ'] || '', label: 'ЕИСДУ' },
        ]
        if (accountPairs.some((account) => Boolean(account.login) !== Boolean(account.password))) {
          failRow(index, 'для учётной записи заполните и логин, и пароль.')
        }
        const department = await client.query(`INSERT INTO departments(name) VALUES ($1)
          ON CONFLICT(name) DO UPDATE SET name=EXCLUDED.name RETURNING id`, [district])
        const duplicate = await client.query(`SELECT 1 FROM employees WHERE lower(full_name)=lower($1) AND department_id=$2`, [name, department.rows[0].id])
        if (duplicate.rowCount) failRow(index, `сотрудник «${name}» уже есть в этом подразделении.`, 409)
        const inserted = await client.query(`INSERT INTO employees(full_name,position,department_id) VALUES ($1,$2,$3) RETURNING id`, [name,role,department.rows[0].id])
        const employeeId = inserted.rows[0].id
        await client.query(`INSERT INTO employee_employment_periods(employee_id,status,reason) VALUES ($1,'active','Добавлен из Excel')`, [employeeId])
        for (const account of accountPairs.filter((item) => item.login && item.password)) {
          const accountRow = await client.query(`INSERT INTO employee_accounts(employee_id,system) VALUES ($1,$2) RETURNING id`, [employeeId,account.system])
          await client.query(`INSERT INTO account_credential_versions(account_id,login,secret_ciphertext,encryption_key_id)
            VALUES ($1,$2,$3,$4)`, [accountRow.rows[0].id,account.login,encryptSecret(account.password),process.env.DATA_ENCRYPTION_KEY_ID || 'primary'])
        }
        await client.query(`INSERT INTO audit_log(entity_type,entity_id,action,actor_id,changes)
          VALUES ('employee',$1,'created',$2,$3::jsonb)`, [employeeId,actorId,JSON.stringify({name,district,source:'excel'})])
      } else if (kind === 'tablets') {
        const brand = row['Марка*'] || ''
        const model = row['Модель*'] || ''
        const inventory = row['Инвентарный номер*'] || ''
        const district = row['Подразделение*'] || ''
        const serial = row['Заводской номер'] || ''
        const statusLabel = row['Состояние'] || 'В резерве'
        const status = statusByLabel[statusLabel]
        if (!brand || !model || !inventory || !district) failRow(index, 'заполните марку, модель, инвентарный номер и подразделение.')
        if (!departments.has(district)) failRow(index, `неизвестное подразделение «${district}».`)
        if (!status) failRow(index, `неизвестное состояние «${statusLabel}».`)
        if (status === 'retired' && !row['Причина списания']) failRow(index, 'укажите причину списания планшета.')
        const department = await client.query(`INSERT INTO departments(name) VALUES ($1)
          ON CONFLICT(name) DO UPDATE SET name=EXCLUDED.name RETURNING id`, [district])
        const now = new Date()
        const inserted = await client.query(`INSERT INTO tablets(brand,model,serial_number,inventory_number,department_id,sim,status,retired_at,retirement_reason)
          VALUES ($1,$2,NULLIF($3,''),$4,$5,NULLIF($6,''),$7,CASE WHEN $7='retired' THEN $9 ELSE NULL END,CASE WHEN $7='retired' THEN NULLIF($8,'') ELSE NULL END)
          RETURNING id`, [brand,model,serial,inventory,department.rows[0].id,row['SIM-карта'] || '',status,row['Причина списания'] || '',now])
        const tabletId = inserted.rows[0].id
        await client.query(`INSERT INTO tablet_status_history(tablet_id,status,reason) VALUES ($1,$2,NULLIF($3,''))`, [tabletId,status,row['Причина списания'] || 'Добавлен из Excel'])
        if (row['Пароль планшета']) {
          await client.query(`INSERT INTO tablet_password_versions(tablet_id,secret_ciphertext,encryption_key_id)
            VALUES ($1,$2,$3)`, [tabletId,encryptSecret(row['Пароль планшета']),process.env.DATA_ENCRYPTION_KEY_ID || 'primary'])
        }
        await client.query(`INSERT INTO audit_log(entity_type,entity_id,action,actor_id,changes)
          VALUES ('tablet',$1,'created',$2,$3::jsonb)`, [tabletId,actorId,JSON.stringify({brand,model,inventory,source:'excel'})])
      } else {
        const name = row['Название ключа*'] || ''
        const password = row['Пароль ключа*'] || ''
        const generatedAt = row['Дата выпуска*'] || ''
        const validUntil = row['Действует до'] || ''
        const sourceFile = row['Исходный файл'] || ''
        const sourceFileMtime = row['Время изменения файла'] || ''
        if (!name || !password || !generatedAt) failRow(index, 'заполните название, пароль и дату выпуска ключа.')
        if (!/^\d{4}-\d{2}-\d{2}$/.test(generatedAt) || (validUntil && !/^\d{4}-\d{2}-\d{2}$/.test(validUntil))) {
          failRow(index, 'укажите даты в формате ГГГГ-ММ-ДД.')
        }
        const generatedTime = Date.parse(`${generatedAt}T00:00:00Z`)
        const validUntilTime = validUntil ? Date.parse(`${validUntil}T00:00:00Z`) : null
        if (
          Number.isNaN(generatedTime) ||
          new Date(generatedTime).toISOString().slice(0, 10) !== generatedAt ||
          (validUntil && (Number.isNaN(validUntilTime) || new Date(validUntilTime).toISOString().slice(0, 10) !== validUntil))
        ) failRow(index, 'укажите корректные календарные даты.')
        if (validUntil && validUntil <= generatedAt) failRow(index, 'срок действия должен быть позже даты выпуска.')
        if (sourceFileMtime && Number.isNaN(Date.parse(sourceFileMtime))) failRow(index, 'укажите корректное время изменения файла.')
        const logical = await client.query(`INSERT INTO vipnet_keys(name,reference_user_label)
          VALUES ($1,NULLIF($2,'')) ON CONFLICT(name) DO NOTHING RETURNING id`, [name,row['Подпись пользователя'] || ''])
        const existingKey = logical.rowCount
          ? logical
          : await client.query('SELECT id FROM vipnet_keys WHERE name=$1', [name])
        const keyId = existingKey.rows[0].id
        const existingVersion = await client.query('SELECT 1 FROM vipnet_key_versions WHERE key_id=$1 AND generated_at::date=$2::date', [keyId,generatedAt])
        if (existingVersion.rowCount) failRow(index, `версия ключа «${name}» с датой ${generatedAt} уже существует.`, 409)
        const encryptedPassword = encryptSecret(password)
        const version = await client.query(`INSERT INTO vipnet_key_versions(key_id,generated_at,valid_until,secret_ciphertext,encryption_key_id,source_file,source_file_mtime,status)
          VALUES ($1,$2::date,NULLIF($3,'')::date,$4,$5,NULLIF($6,''),NULLIF($7,'')::timestamptz,'available') RETURNING id`, [keyId,generatedAt,validUntil,encryptedPassword,process.env.DATA_ENCRYPTION_KEY_ID || 'primary',sourceFile,sourceFileMtime])
        await client.query(`INSERT INTO vipnet_key_credential_versions(key_version_id,secret_ciphertext,encryption_key_id,valid_from)
          VALUES ($1,$2,$3,$4::date)`, [version.rows[0].id,encryptedPassword,process.env.DATA_ENCRYPTION_KEY_ID || 'primary',generatedAt])
        await client.query(`INSERT INTO audit_log(entity_type,entity_id,action,actor_id,changes)
          VALUES ('vipnet_key',$1,'created',$2,$3::jsonb)`, [version.rows[0].id,actorId,JSON.stringify({name,generatedAt,source:'excel'})])
      }
    }
    await client.query('COMMIT')
    res.json({ imported: rows.length })
  } catch (error) {
    await client.query('ROLLBACK')
    if (error.status) return res.status(error.status).json({ error: error.message })
    if (error.code === '23505') return res.status(409).json({ error: 'В файле есть повторяющиеся номера или версия VipNet-ключа уже существует. Изменения не сохранены.' })
    if (error.code === '22007' || error.code === '22008') return res.status(400).json({ error: 'Проверьте даты: ожидается формат ГГГГ-ММ-ДД.' })
    console.error('Excel import failed:', error.message)
    res.status(500).json({ error: 'Не удалось импортировать данные. Изменения не сохранены.' })
  } finally {
    client.release()
  }
})

const adminUser = await pool.query(`INSERT INTO app_users(login,password_hash) VALUES ($1,$2)
  ON CONFLICT(login) DO UPDATE SET password_hash=EXCLUDED.password_hash,updated_at=now() RETURNING id`, [adminLogin,adminHash])
const adminId = adminUser.rows[0].id
app.listen(port, '127.0.0.1', () => console.log(`API listening at http://127.0.0.1:${port} (admin ${adminId})`))
