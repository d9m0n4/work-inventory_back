import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import XLSX from 'xlsx'
import pg from 'pg'

const { Pool } = pg
const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const sourceDir = process.env.SOURCE_DATA_DIR || path.join(project, 'work/source-data')
const snapshotAt = new Date('2025-12-23T00:00:00+03:00')
const shouldApply = process.argv.includes('--apply')
const encryptionKey = Buffer.from(process.env.DATA_ENCRYPTION_KEY || '', 'hex')
const text = (value) => String(value ?? '').trim()
const normalize = (value) => text(value).toLocaleLowerCase('ru').replaceAll('ё', 'е').replace(/\s+/g, ' ')

const files = await fs.readdir(sourceDir)
const workbook = (part) => {
  const name = files.find((candidate) => candidate.normalize('NFC').toLocaleLowerCase('ru').includes(part.normalize('NFC').toLocaleLowerCase('ru')))
  if (!name) throw new Error(`Не найден файл источника: ${part}`)
  return XLSX.readFile(path.join(sourceDir, name), { cellDates: true })
}
const rowsOf = (book, sheet) => XLSX.utils.sheet_to_json(book.Sheets[sheet], { header: 1, defval: null, raw: false, blankrows: false })
const encrypt = (value) => {
  const nonce = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey, nonce)
  const body = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()])
  return Buffer.concat([nonce, cipher.getAuthTag(), body])
}

const departments = new Map([['яранск', 'Яранск'], ['кикнур', 'Кикнур'], ['санчурск', 'Санчурск'], ['тужа', 'Тужа']])
const inventoryBook = workbook('Планшеты  на 23.12.2025')
const sourceTablets = new Map()
for (const sheet of inventoryBook.SheetNames) {
  const district = departments.get(normalize(sheet))
  if (!district) continue
  for (const row of rowsOf(inventoryBook, sheet)) {
    const inventory = text(row[6])
    if (!/^\d{6,}$/.test(inventory)) continue
    const marker = normalize(row[1])
    const status = marker === 'списан' ? 'retired' : marker === 'ремонт' ? 'repair' : row[1] ? 'in_use' : 'reserve'
    const sourceBrand = text(row[4])
    sourceTablets.set(inventory, {
      inventory,
      district,
      employeeName: ['retired', 'repair'].includes(status) ? '' : text(row[1]),
      status,
      sourceBrand,
    })
  }
}

const catalog = new Map()
const catalogBook = workbook('Все планшеты')
for (const sheet of catalogBook.SheetNames) {
  for (const row of rowsOf(catalogBook, sheet)) {
    const inventory = row.map(text).find((cell) => sourceTablets.has(cell))
    if (!inventory) continue
    const description = text(row[0])
    catalog.set(inventory, {
      brand: /aquarius|аквариус/i.test(description) ? 'Aquarius'
        : /prestigio|престиж/i.test(description) ? 'Prestigio'
          : /dexp/i.test(description) ? 'Dexp'
          : /blackview/i.test(description) ? 'Blackview'
            : description.split(/\s+/)[0] || 'Не определена',
      model: description.replace(/^(?:Мобильное автоматизированное рабочее место|Планшетный компьютер)\s*/i, '').trim() || 'Не определена',
      serial: row.map(text).find((cell) => /^(?:ANS|INS)\d{7,}$/i.test(cell)) || '',
    })
  }
}

const passwordBook = workbook('Планшеты пароли')
const passwordsBySuffix = new Map()
for (const row of rowsOf(passwordBook, passwordBook.SheetNames[0])) {
  const suffix = text(row[0]).replace(/\D/g, '').slice(-4).padStart(4, '0')
  const password = text(row[1])
  if (!suffix || !password) continue
  const values = passwordsBySuffix.get(suffix) || new Set()
  values.add(password)
  passwordsBySuffix.set(suffix, values)
}

const ownerCounts = new Map()
for (const tablet of sourceTablets.values()) {
  if (tablet.status !== 'in_use' || !tablet.employeeName) continue
  const key = `${normalize(tablet.employeeName)}|${tablet.district}`
  ownerCounts.set(key, (ownerCounts.get(key) || 0) + 1)
}
const records = [...sourceTablets.values()].map((tablet) => {
  const catalogEntry = catalog.get(tablet.inventory)
  const brand = catalogEntry?.brand || (/aquarius|аквариус/i.test(tablet.sourceBrand) ? 'Aquarius'
    : /prestigio|престиж/i.test(tablet.sourceBrand) ? 'Prestigio'
      : /dexp/i.test(tablet.sourceBrand) ? 'Dexp'
      : /blackview/i.test(tablet.sourceBrand) ? 'Blackview'
        : 'Не определена')
  const model = catalogEntry?.model || 'Не определена'
  const serial = catalogEntry?.serial || ''
  const suffix = serial ? serial.replace(/\D/g, '').slice(-4).padStart(4, '0') : ''
  const passwordOptions = suffix ? passwordsBySuffix.get(suffix) : undefined
  const password = passwordOptions?.size === 1 ? [...passwordOptions][0] : ''
  const ownerKey = `${normalize(tablet.employeeName)}|${tablet.district}`
  return {
    ...tablet,
    brand,
    model,
    serial,
    password,
    catalogMatched: Boolean(catalogEntry),
    ownerConflict: Boolean(tablet.employeeName && ownerCounts.get(ownerKey) > 1),
  }
})

if (shouldApply && encryptionKey.length !== 32) throw new Error('DATA_ENCRYPTION_KEY должен содержать 32 байта в hex')
if (!process.env.DATABASE_URL) throw new Error('Укажите DATABASE_URL в .env')
const pool = new Pool({ connectionString: process.env.DATABASE_URL })
const client = await pool.connect()
try {
  const existing = await client.query('SELECT inventory_number FROM tablets WHERE inventory_number = ANY($1::text[])', [records.map((record) => record.inventory)])
  const existingInventory = new Set(existing.rows.map((row) => row.inventory_number))
  const missing = records.filter((record) => !existingInventory.has(record.inventory))
  const serials = missing.map((record) => record.serial).filter(Boolean)
  if (serials.length) {
    const duplicateSerials = await client.query('SELECT serial_number FROM tablets WHERE serial_number = ANY($1::text[])', [serials])
    if (duplicateSerials.rowCount) throw new Error('Некоторые заводские номера отсутствующих планшетов уже заняты в БД.')
  }
  const employeeRows = await client.query(`SELECT e.id,e.full_name,d.name AS district,p.status
    FROM employees e JOIN departments d ON d.id=e.department_id
    JOIN employee_employment_periods p ON p.employee_id=e.id AND p.valid_to IS NULL`)
  const employeesByName = new Map()
  for (const employee of employeeRows.rows) {
    const key = `${normalize(employee.full_name)}|${employee.district}`
    const candidates = employeesByName.get(key) || []
    candidates.push(employee)
    employeesByName.set(key, candidates)
  }
  const currentAssignments = new Set((await client.query('SELECT employee_id FROM tablet_assignments WHERE returned_at IS NULL')).rows.map((row) => row.employee_id))
  const departmentsByName = new Map((await client.query('SELECT id,name FROM departments')).rows.map((row) => [row.name, row.id]))
  for (const record of missing) if (!departmentsByName.has(record.district)) throw new Error(`Подразделение «${record.district}» отсутствует в БД.`)

  const toAssign = new Map()
  for (const record of missing) {
    if (record.status !== 'in_use' || !record.employeeName || record.ownerConflict) continue
    const candidates = employeesByName.get(`${normalize(record.employeeName)}|${record.district}`) || []
    if (candidates.length === 1 && candidates[0].status === 'active' && !currentAssignments.has(candidates[0].id)) {
      toAssign.set(record.inventory, candidates[0].id)
      currentAssignments.add(candidates[0].id)
    }
  }

  if (!shouldApply) {
    console.log(JSON.stringify({ mode: 'dry-run', sourceTablets: records.length, alreadyPresent: existingInventory.size, toImport: missing.length, withKnownCatalog: missing.filter((record) => record.catalogMatched).length, modelNeedsManualEntry: missing.filter((record) => !record.catalogMatched).length, assignmentsToRestore: toAssign.size, retired: missing.filter((record) => record.status === 'retired').length, repair: missing.filter((record) => record.status === 'repair').length, withPassword: missing.filter((record) => record.password).length }))
  } else {
    await client.query('BEGIN')
    for (const record of missing) {
      const reason = record.status === 'retired' ? 'Списан согласно реестру на 23.12.2025'
        : record.status === 'repair' ? 'Отметка «ремонт» в реестре на 23.12.2025'
          : !record.catalogMatched ? 'Модель и заводской номер отсутствуют в каталоге; требуется заполнить вручную'
            : 'Начальный импорт по реестру на 23.12.2025'
      const inserted = await client.query(`INSERT INTO tablets(brand,model,serial_number,inventory_number,department_id,status,retired_at,retirement_reason)
        VALUES ($1,$2,NULLIF($3,''),$4,$5,$6,CASE WHEN $6='retired' THEN $7::timestamptz ELSE NULL::timestamptz END,CASE WHEN $6='retired' THEN $8 ELSE NULL END)
        RETURNING id`, [record.brand,record.model,record.serial,record.inventory,departmentsByName.get(record.district),record.status,snapshotAt,reason])
      const tabletId = inserted.rows[0].id
      await client.query('INSERT INTO tablet_status_history(tablet_id,status,valid_from,reason) VALUES ($1,$2,$3,$4)', [tabletId,record.status,snapshotAt,reason])
      if (record.password) {
        await client.query(`INSERT INTO tablet_password_versions(tablet_id,secret_ciphertext,encryption_key_id,valid_from)
          VALUES ($1,$2,$3,$4)`, [tabletId,encrypt(record.password),process.env.DATA_ENCRYPTION_KEY_ID || 'primary',snapshotAt])
      }
      const employeeId = toAssign.get(record.inventory)
      if (employeeId) {
        await client.query(`INSERT INTO tablet_assignments(tablet_id,employee_id,assigned_at,note)
          VALUES ($1,$2,$3,'Восстановлено по реестру на 23.12.2025')`, [tabletId,employeeId,snapshotAt])
      }
      await client.query(`INSERT INTO audit_log(entity_type,entity_id,action,changes)
        VALUES ('tablet',$1,'created',$2::jsonb)`, [tabletId,JSON.stringify({ inventory: record.inventory, status: record.status, source: 'inventory-correction-2025-12-23', catalogMatched: record.catalogMatched, employeeAssigned: Boolean(employeeId) })])
    }
    await client.query('COMMIT')
    console.log(JSON.stringify({ mode: 'applied', imported: missing.length, assignmentsRestored: toAssign.size, modelNeedsManualEntry: missing.filter((record) => !record.catalogMatched).length, withPassword: missing.filter((record) => record.password).length }))
  }
} catch (error) {
  await client.query('ROLLBACK').catch(() => {})
  throw error
} finally {
  client.release()
  await pool.end()
}
