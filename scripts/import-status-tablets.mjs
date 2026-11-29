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
const secretKey = Buffer.from(process.env.DATA_ENCRYPTION_KEY || '', 'hex')

const text = (value) => String(value ?? '').trim()
const normalize = (value) => text(value).toLocaleLowerCase('ru').replaceAll('ё', 'е').replace(/\s+/g, ' ')
const files = await fs.readdir(sourceDir)
const fileFor = (part) => {
  const name = files.find((candidate) => candidate.normalize('NFC').toLocaleLowerCase('ru').includes(part.normalize('NFC').toLocaleLowerCase('ru')))
  if (!name) throw new Error(`Не найден файл источника: ${part}`)
  return path.join(sourceDir, name)
}
const readBook = (part) => XLSX.readFile(fileFor(part), { cellDates: true })
const rowsOf = (book, sheet) => XLSX.utils.sheet_to_json(book.Sheets[sheet], { header: 1, defval: null, raw: false, blankrows: false })
const encrypt = (value) => {
  const nonce = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', secretKey, nonce)
  const body = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()])
  return Buffer.concat([nonce, cipher.getAuthTag(), body])
}

const departmentBySheet = new Map([['яранск', 'Яранск']])
const inventoryBook = readBook('Планшеты  на 23.12.2025')
const tablets = new Map()
for (const sheet of inventoryBook.SheetNames) {
  const district = departmentBySheet.get(normalize(sheet))
  if (!district) continue
  for (const row of rowsOf(inventoryBook, sheet)) {
    const inventory = text(row[6])
    const marker = normalize(row[1])
    if (!/^\d{6,}$/.test(inventory) || !['списан', 'ремонт'].includes(marker)) continue
    tablets.set(inventory, {
      inventory,
      district,
      status: marker === 'списан' ? 'retired' : 'repair',
      label: marker,
    })
  }
}

const catalog = new Map()
const catalogBook = readBook('Все планшеты')
for (const sheet of catalogBook.SheetNames) {
  for (const row of rowsOf(catalogBook, sheet)) {
    const inventory = row.map(text).find((cell) => tablets.has(cell))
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

const passwordBook = readBook('Планшеты пароли')
const passwordsBySuffix = new Map()
for (const row of rowsOf(passwordBook, passwordBook.SheetNames[0])) {
  const suffix = text(row[0]).replace(/\D/g, '').slice(-4).padStart(4, '0')
  const password = text(row[1])
  if (!suffix || !password) continue
  const values = passwordsBySuffix.get(suffix) || new Set()
  values.add(password)
  passwordsBySuffix.set(suffix, values)
}

const records = [...tablets.values()].map((tablet) => {
  const device = catalog.get(tablet.inventory)
  if (!device) throw new Error(`Не удалось сопоставить инвентарный номер ${tablet.inventory} с каталогом устройств`)
  const suffix = device.serial ? device.serial.replace(/\D/g, '').slice(-4).padStart(4, '0') : ''
  const possiblePasswords = suffix ? passwordsBySuffix.get(suffix) : undefined
  const password = possiblePasswords?.size === 1 ? [...possiblePasswords][0] : ''
  return { ...tablet, ...device, password }
})

if (shouldApply && secretKey.length !== 32) throw new Error('DATA_ENCRYPTION_KEY должен содержать 32 байта в hex')
if (!process.env.DATABASE_URL) throw new Error('Укажите DATABASE_URL в .env')

const pool = new Pool({ connectionString: process.env.DATABASE_URL })
const client = await pool.connect()
try {
  const inventoryNumbers = records.map((record) => record.inventory)
  const duplicates = await client.query('SELECT inventory_number FROM tablets WHERE inventory_number = ANY($1::text[])', [inventoryNumbers])
  if (duplicates.rowCount) throw new Error(`В БД уже есть инвентарные номера: ${duplicates.rows.map((row) => row.inventory_number).join(', ')}`)
  const serials = records.map((record) => record.serial).filter(Boolean)
  if (serials.length) {
    const serialDuplicates = await client.query('SELECT serial_number FROM tablets WHERE serial_number = ANY($1::text[])', [serials])
    if (serialDuplicates.rowCount) throw new Error('Часть заводских номеров уже используется в БД; импорт остановлен.')
  }
  const department = await client.query('SELECT id FROM departments WHERE name = $1', ['Яранск'])
  if (!department.rowCount) throw new Error('Подразделение «Яранск» отсутствует в БД.')

  if (!shouldApply) {
    console.log(JSON.stringify({ mode: 'dry-run', tablets: records.length, retired: records.filter((row) => row.status === 'retired').length, repair: records.filter((row) => row.status === 'repair').length, withPassword: records.filter((row) => row.password).length }))
  } else {
    await client.query('BEGIN')
    for (const record of records) {
      const reason = record.status === 'retired'
        ? 'Списан согласно реестру на 23.12.2025'
        : 'Отметка «ремонт» в реестре на 23.12.2025'
      const inserted = await client.query(`INSERT INTO tablets(brand,model,serial_number,inventory_number,department_id,status,retired_at,retirement_reason)
        VALUES ($1,$2,NULLIF($3,''),$4,$5,$6,CASE WHEN $6='retired' THEN $7::timestamptz ELSE NULL::timestamptz END,CASE WHEN $6='retired' THEN $8 ELSE NULL END)
        RETURNING id`, [record.brand,record.model,record.serial,record.inventory,department.rows[0].id,record.status,snapshotAt,reason])
      const tabletId = inserted.rows[0].id
      await client.query('INSERT INTO tablet_status_history(tablet_id,status,valid_from,reason) VALUES ($1,$2,$3,$4)', [tabletId,record.status,snapshotAt,reason])
      if (record.password) {
        await client.query(`INSERT INTO tablet_password_versions(tablet_id,secret_ciphertext,encryption_key_id,valid_from)
          VALUES ($1,$2,$3,$4)`, [tabletId,encrypt(record.password),process.env.DATA_ENCRYPTION_KEY_ID || 'primary',snapshotAt])
      }
      await client.query(`INSERT INTO audit_log(entity_type,entity_id,action,changes)
        VALUES ('tablet',$1,'created',$2::jsonb)`, [tabletId,JSON.stringify({ inventory: record.inventory, status: record.status, source: 'inventory-correction-2025-12-23' })])
    }
    await client.query('COMMIT')
    console.log(JSON.stringify({ mode: 'applied', tablets: records.length, retired: records.filter((row) => row.status === 'retired').length, repair: records.filter((row) => row.status === 'repair').length, withPassword: records.filter((row) => row.password).length }))
  }
} catch (error) {
  await client.query('ROLLBACK').catch(() => {})
  throw error
} finally {
  client.release()
  await pool.end()
}
