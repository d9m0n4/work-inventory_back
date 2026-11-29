import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import XLSX from 'xlsx'
import pg from 'pg'

const { Pool } = pg
const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const sourceDir = process.env.SOURCE_DATA_DIR || path.join(project, 'work/source-data')
const pool = new Pool({ connectionString: process.env.DATABASE_URL })
const key = Buffer.from(process.env.DATA_ENCRYPTION_KEY || '', 'hex')
const snapshotAt = new Date('2025-12-23T00:00:00+03:00')
if (key.length !== 32) throw new Error('DATA_ENCRYPTION_KEY must be 32 bytes in hex')

const text = (value) => String(value ?? '').trim()
const normalize = (value) => text(value).toLocaleLowerCase('ru').replaceAll('ё', 'е').replace(/\s+/g, ' ')
const fileFor = async (part) => {
  const names = await fs.readdir(sourceDir)
  const match = names.find((name) => name.normalize('NFC').toLocaleLowerCase('ru').includes(part.normalize('NFC').toLocaleLowerCase('ru')))
  if (!match) throw new Error(`Source file not found: ${part}`)
  return path.join(sourceDir, match)
}
const workbook = async (part) => XLSX.readFile(await fileFor(part), { cellDates: true })
const rowsOf = (book, sheet) => XLSX.utils.sheet_to_json(book.Sheets[sheet], { header: 1, defval: null, raw: false, blankrows: false })
const encrypt = (value) => {
  const nonce = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce)
  const body = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()])
  return Buffer.concat([nonce, cipher.getAuthTag(), body])
}
const employees = new Map()
const tablets = new Map()
const accounts = new Map()
const keys = new Map()
const unresolvedInventory = new Set()
const ambiguousAccounts = new Set()
const ownerCounts = new Map()
const keyTargetsByName = new Map()
const keysByTablet = new Map()
const departments = ['Яранск', 'Кикнур', 'Санчурск', 'Тужа']
const departmentBySheet = new Map([['яранск', 'Яранск'], ['санчурск', 'Санчурск'], ['кикнур', 'Кикнур'], ['тужа', 'Тужа']])

// Canonical inventory and employee ownership come only from the dated inventory.
const inventoryBook = await workbook('Планшеты  на 23.12.2025')
for (const sheet of inventoryBook.SheetNames) {
  const department = departmentBySheet.get(normalize(sheet))
  if (!department) continue
  for (const row of rowsOf(inventoryBook, sheet)) {
    const inventory = text(row[6])
    if (!/^\d{6,}$/.test(inventory)) continue
    const name = text(row[1])
    const position = text(row[2])
    const marker = normalize(name)
    const status = marker === 'списан' ? 'retired' : marker === 'ремонт' ? 'repair' : name ? 'in_use' : 'reserve'
    const employeeName = ['retired', 'repair'].includes(status) ? '' : name
    const record = { inventory, name: employeeName, department, position, sourceBrand: text(row[4]), status, departmentSource: sheet }
    if (tablets.has(inventory)) throw new Error(`Duplicate inventory number in source: ${inventory}`)
    tablets.set(inventory, record)
    if (employeeName) employees.set(`${normalize(employeeName)}|${department}`, { name: employeeName, department, position })
  }
}

// Match inventory numbers to model/serial using the separate device register.
const deviceBook = await workbook('Все планшеты')
const catalog = new Map()
for (const sheet of deviceBook.SheetNames) {
  for (const row of rowsOf(deviceBook, sheet)) {
    const inventory = row.map(text).find((cell) => tablets.has(cell))
    if (!inventory) continue
    const description = text(row[0])
    const brand = /aquarius|аквариус/i.test(description) ? 'Aquarius'
      : /prestigio|престижио|престиж/i.test(description) ? 'Prestigio'
        : /dexp/i.test(description) ? 'Dexp'
          : /blackview/i.test(description) ? 'Blackview'
            : description.split(/\s+/)[0] || 'Не определена'
    const model = description.replace(/^(?:Мобильное автоматизированное рабочее место|Планшетный компьютер)\s*/i, '').trim() || 'Не определена'
    const serial = row.map(text).find((cell) => /^(?:ANS|INS)\d{7,}$/i.test(cell)) || ''
    if (catalog.has(inventory)) throw new Error(`Duplicate device catalog match for inventory ${inventory}`)
    catalog.set(inventory, { brand, model, serial, sourceSheet: sheet })
  }
}
for (const inventory of tablets.keys()) if (!catalog.has(inventory)) unresolvedInventory.add(inventory)
for (const tablet of tablets.values()) {
  if (!tablet.name || tablet.status !== 'in_use') continue
  const ownerKey = `${normalize(tablet.name)}|${tablet.department}`
  ownerCounts.set(ownerKey, (ownerCounts.get(ownerKey) || 0) + 1)
}
const conflictedOwners = new Set([...ownerCounts].filter(([, count]) => count > 1).map(([owner]) => owner))
const unresolvedAssignments = new Set([...tablets.values()]
  .filter((tablet) => tablet.name && tablet.status === 'in_use' && conflictedOwners.has(`${normalize(tablet.name)}|${tablet.department}`))
  .map((tablet) => tablet.inventory))

// EAIS credentials: columns I/J on the helpers sheet, with the name in K.
const ods = await workbook('Данные по планшетам.ods')
for (const row of rowsOf(ods, 'Планшеты_помощники')) {
  const login = text(row[8]); const password = text(row[9]); const name = text(row[10])
  if (login && password && name) {
    const employee = [...employees.values()].find((item) => normalize(item.name) === normalize(name))
    if (employee) accounts.set(`${normalize(employee.name)}|${employee.department}|EAIS`, { employee, system: 'EAIS', login, password })
  }
}

// ЕИСДУ is sourced from the six user-specified district exports.
const eisduParts = [
  'МКЦСОН в Яранском районе (пгт Кикнур)',
  'МКЦСОН в Яранском районе (пгт Санчурск)',
  'МКЦСОН в Яранском районе (пгт Тужа)',
  'Яранский соц', 'Тужинский 2', 'Яранский.xlsx',
]
const eisduCandidates = new Map()
for (const part of eisduParts) {
  const book = await workbook(part)
  for (const row of rowsOf(book, book.SheetNames[0]).slice(1)) {
    const login = text(row[2]); const password = text(row[3])
    const name = [row[4], row[5], row[6]].map(text).filter(Boolean).join(' ')
    if (!login || !password || !name) continue
    const matches = [...employees.values()].filter((item) => normalize(item.name) === normalize(name))
    if (matches.length !== 1) {
      if (matches.length > 1) ambiguousAccounts.add(normalize(name))
      continue
    }
    const employee = matches[0]
    const account = { employee, system: 'EISDU', login, password }
    const accountKey = `${normalize(employee.name)}|${employee.department}|EISDU`
    const candidates = eisduCandidates.get(accountKey) || []
    candidates.push(account)
    eisduCandidates.set(accountKey, candidates)
  }
}
for (const [accountKey, candidates] of eisduCandidates) {
  const pom = candidates.filter((item) => item.login.toLocaleLowerCase('ru').includes('pom'))
  if (pom.length === 1) accounts.set(accountKey, pom[0])
  else if (pom.length > 1 || candidates.length > 1) ambiguousAccounts.add(accountKey.split('|')[0])
  else accounts.set(accountKey, candidates[0])
}

// Tablet password lookup by the last four digits of the factory serial.
const passwordBook = await workbook('Планшеты пароли')
const passwordsBySuffix = new Map()
for (const row of rowsOf(passwordBook, passwordBook.SheetNames[0])) {
  const suffix = text(row[0]).replace(/\D/g, '').slice(-4).padStart(4, '0')
  const password = text(row[1])
  if (suffix && password) {
    const values = passwordsBySuffix.get(suffix) || new Set()
    values.add(password)
    passwordsBySuffix.set(suffix, values)
  }
}

// Keys are unique by name/version; the workbook's mtime is an import snapshot,
// not a claim about the original key-generation date.
const keyPath = await fileFor('ключи - планшеты')
const keyBook = XLSX.readFile(keyPath, { cellDates: true })
const keyRows = rowsOf(keyBook, keyBook.SheetNames[0]).slice(1)
const keyMtime = await fs.stat(keyPath).then((stat) => stat.mtime)
for (const row of keyRows) {
  const deviceRef = text(row[0]); const name = text(row[1]); const label = text(row[2]); const password = text(row[3])
  if (!name || !password) continue
  const existing = keys.get(name)
  if (existing && existing.password !== password) throw new Error(`Conflicting passphrases for VipNet key ${name}; import needs manual review`)
  const device = [...tablets.values()].find((item) => catalog.get(item.inventory)?.serial === deviceRef)
  keys.set(name, { name, label: label || existing?.label || '', password })
  if (device) {
    const targets = keyTargetsByName.get(name) || new Set(); targets.add(device.inventory); keyTargetsByName.set(name, targets)
    const names = keysByTablet.get(device.inventory) || new Set(); names.add(name); keysByTablet.set(device.inventory, names)
  }
}
const ambiguousKeyAssignments = new Set()
for (const [inventory, names] of keysByTablet) {
  if (names.size !== 1) { ambiguousKeyAssignments.add(inventory); continue }
  const [name] = names
  const targets = keyTargetsByName.get(name)
  if (targets?.size !== 1) { ambiguousKeyAssignments.add(inventory); continue }
  keys.get(name).tabletInventory = inventory
}

const reviewRows = [...tablets.values()].filter((item) => unresolvedInventory.has(item.inventory) || unresolvedAssignments.has(item.inventory)).map((item) => ({
  inventory: item.inventory, employee: item.name || null, department: item.department,
  reason: unresolvedInventory.has(item.inventory) ? 'no_catalog_match' : 'employee_multiple_tablets',
}))
for (const inventory of ambiguousKeyAssignments) reviewRows.push({ inventory, employee: null, department: tablets.get(inventory)?.department || null, reason: 'multiple_or_reused_vipnet_keys' })
await fs.writeFile(path.join(project, 'work/import-review.json'), JSON.stringify(reviewRows, null, 2), { mode: 0o600 })
const stats = { employees: employees.size, inventoryTablets: tablets.size, catalogMatches: catalog.size,
  tabletsToImport: tablets.size, unmatchedInventory: unresolvedInventory.size,
  retiredTablets: [...tablets.values()].filter((item) => item.status === 'retired').length,
  repairTablets: [...tablets.values()].filter((item) => item.status === 'repair').length,
  conflictingAssignmentTablets: unresolvedAssignments.size,
  ambiguousKeyAssignmentTablets: ambiguousKeyAssignments.size,
  accounts: accounts.size, eais: [...accounts.values()].filter((item) => item.system === 'EAIS').length,
  eisdu: [...accounts.values()].filter((item) => item.system === 'EISDU').length,
  ambiguousAccountMatches: ambiguousAccounts.size, vipnetKeys: keys.size }
const client = await pool.connect()
try {
  await client.query('BEGIN')
  const existing = await client.query('SELECT (SELECT count(*) FROM tablets) AS tablets, (SELECT count(*) FROM employees) AS employees')
  if (Number(existing.rows[0].tablets) || Number(existing.rows[0].employees)) throw new Error('The domain tables are not empty; refusing to duplicate or overwrite data')

  const departmentIds = new Map()
  for (const name of departments) {
    const result = await client.query('INSERT INTO departments(name) VALUES ($1) ON CONFLICT(name) DO UPDATE SET name=EXCLUDED.name RETURNING id', [name])
    departmentIds.set(name, result.rows[0].id)
  }
  const employeeIds = new Map()
  for (const employee of employees.values()) {
    const result = await client.query(`INSERT INTO employees(full_name, position, department_id)
      VALUES ($1,$2,$3) RETURNING id`, [employee.name, employee.position || null, departmentIds.get(employee.department)])
    employeeIds.set(`${normalize(employee.name)}|${employee.department}`, result.rows[0].id)
    await client.query(`INSERT INTO employee_employment_periods(employee_id,status,valid_from,reason)
      VALUES ($1,'active',$2,'Начальный импорт из реестра на 23.12.2025')`, [result.rows[0].id, snapshotAt])
  }
  const tabletIds = new Map()
  for (const tablet of tablets.values()) {
    const device = catalog.get(tablet.inventory) || {
      brand: /aquarius|аквариус/i.test(tablet.sourceBrand) ? 'Aquarius'
        : /prestigio|престиж/i.test(tablet.sourceBrand) ? 'Prestigio'
          : /dexp/i.test(tablet.sourceBrand) ? 'Dexp'
          : /blackview/i.test(tablet.sourceBrand) ? 'Blackview'
            : 'Не определена',
      model: 'Не определена',
      serial: '',
    }
    const serial = device.serial || null
    const brand = device.brand === 'Не определена' ? 'Не определена' : device.brand
    const status = tablet.status
    const result = await client.query(`INSERT INTO tablets(brand,model,serial_number,inventory_number,department_id,status,retired_at,retirement_reason)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`, [brand, device.model, serial, tablet.inventory,
      departmentIds.get(tablet.department), status, tablet.status === 'retired' ? snapshotAt : null, tablet.status === 'retired' ? 'Списан согласно реестру на 23.12.2025' : null])
    const tabletId = result.rows[0].id
    tabletIds.set(tablet.inventory, tabletId)
    const statusReason = status === 'retired' ? 'Списан согласно реестру на 23.12.2025'
      : status === 'repair' ? 'Отметка «ремонт» в реестре на 23.12.2025'
      : unresolvedInventory.has(tablet.inventory) ? 'Модель/заводской номер отсутствуют в каталоге; проверка вручную'
        : 'Начальный импорт из реестра на 23.12.2025'
    await client.query(`INSERT INTO tablet_status_history(tablet_id,status,valid_from,reason)
      VALUES ($1,$2,$3,$4)`, [tabletId,status,snapshotAt,statusReason])
    const ownerKey = tablet.status === 'in_use' && tablet.name ? `${normalize(tablet.name)}|${tablet.department}` : ''
    const employeeId = ownerKey && !conflictedOwners.has(ownerKey) ? employeeIds.get(ownerKey) : null
    if (employeeId) await client.query(`INSERT INTO tablet_assignments(tablet_id,employee_id,assigned_at,note)
      VALUES ($1,$2,$3,'Начальное назначение по реестру на 23.12.2025')`, [tabletId,employeeId,snapshotAt])
    if (device.serial) {
      const suffix = device.serial.replace(/\D/g,'').slice(-4).padStart(4,'0')
      const passwordValues = passwordsBySuffix.get(suffix)
      if (passwordValues?.size === 1) await client.query(`INSERT INTO tablet_password_versions(tablet_id,secret_ciphertext,encryption_key_id,valid_from)
        VALUES ($1,$2,'local-dev-key',$3)`, [tabletId,encrypt([...passwordValues][0]),snapshotAt])
    }
  }
  for (const account of accounts.values()) {
    const employeeId = employeeIds.get(`${normalize(account.employee.name)}|${account.employee.department}`)
    if (!employeeId) continue
    const row = await client.query('INSERT INTO employee_accounts(employee_id,system) VALUES ($1,$2) RETURNING id', [employeeId,account.system])
    await client.query(`INSERT INTO account_credential_versions(account_id,login,secret_ciphertext,encryption_key_id,valid_from)
      VALUES ($1,$2,$3,'local-dev-key',$4)`, [row.rows[0].id,account.login,encrypt(account.password),snapshotAt])
  }
  for (const item of keys.values()) {
    const logical = await client.query(`INSERT INTO vipnet_keys(name,reference_user_label)
      VALUES ($1,$2) RETURNING id`, [item.name,item.label || null])
    const version = await client.query(`INSERT INTO vipnet_key_versions(key_id,generated_at,secret_ciphertext,encryption_key_id,source_file,source_file_mtime,status)
      VALUES ($1,$2,$3,'local-dev-key',$4,$2,'available') RETURNING id`, [logical.rows[0].id,keyMtime,encrypt(item.password),'ключи - планшеты.xlsx'])
    const targetTablet = item.tabletInventory ? tablets.get(item.tabletInventory) : null
    const tabletId = targetTablet && !['repair', 'retired'].includes(targetTablet.status)
      ? tabletIds.get(item.tabletInventory)
      : null
    if (tabletId) await client.query(`INSERT INTO vipnet_key_assignments(key_version_id,tablet_id,assigned_at,note)
      VALUES ($1,$2,$3,'Сопоставление по серийному номеру из таблицы ключей')`, [version.rows[0].id,tabletId,snapshotAt])
  }
  await client.query('COMMIT')
  console.log(JSON.stringify(stats))
} catch (error) {
  await client.query('ROLLBACK')
  throw error
} finally {
  client.release()
  await pool.end()
}
