// Runs the real apps-script/Code.gs against small fakes of the Google
// services it uses. No network, no Google account. `npm test`
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, createHmac, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const CODE = new URL('../apps-script/Code.gs', import.meta.url)
const NEW = readFileSync(CODE, 'utf8')

class FakeSheet {
  constructor(name) { this.name = name; this.rows = []; this.max = 5 }
  appendRow(r) { this.rows.push([...r]); this.max = Math.max(this.max, this.rows.length) }
  deleteRow(n) { this.rows.splice(n - 1, 1) }
  getLastRow() { return this.rows.length }
  getMaxRows() { return this.max }
  insertRowsAfter(_, n) { this.max += n }
  hideSheet() {}
  getDataRange() { return this.getRange(1, 1, Math.max(1, this.rows.length), Math.max(1, ...this.rows.map((r) => r.length))) }
  getRange(r, c, h = 1, w = 1) {
    if (r + h - 1 > this.max) throw new Error('range out of bounds')
    const sh = this
    return {
      getValues: () => Array.from({ length: h }, (_, i) =>
        Array.from({ length: w }, (_, j) => sh.rows[r - 1 + i]?.[c - 1 + j] ?? '')),
      getValue() { return this.getValues()[0][0] },
      setValue(v) { (sh.rows[r - 1] ??= [])[c - 1] = v },
      setValues(vs) { vs.forEach((row, i) => row.forEach((v, j) => { (sh.rows[r - 1 + i] ??= [])[c - 1 + j] = v })) },
    }
  }
}

function world() {
  const files = new Map()
  const folders = []
  const logs = []
  const props = new Map()
  const w = { files, folders, logs, props, newFileAccess: 'PRIVATE', copies: [] }
  w.addBackup = (folder, name, created) => {
    const f = { created, getName: () => name, getDateCreated: () => new Date(f.created), setTrashed: () => { folder.files = folder.files.filter((x) => x !== f) } }
    folder.files.push(f)
  }
  const iter = (xs) => { let i = 0; return { hasNext: () => i < xs.length, next: () => xs[i++] } }
  const mkFolder = (name, access = 'PRIVATE') => {
    const f = {
      name, access, children: [], files: [],
      getFoldersByName: (n) => iter(f.children.filter((c) => c.name === n)),
      createFolder: (n) => { const c = mkFolder(n, f.access); f.children.push(c); return c },
      getFiles: () => iter(f.files), getSharingAccess: () => f.access, getUrl: () => 'folder:' + name,
    }
    folders.push(f)
    return f
  }
  w.root = mkFolder('root')
  w.mkFolder = mkFolder
  const mkSs = (name, access, parent) => {
    const id = 'ss' + files.size
    const sheets = []
    const ss = {
      getId: () => id, getUrl: () => 'url:' + id, sheets, name,
      getSheetByName: (n) => sheets.find((s) => s.name === n) ?? null,
      insertSheet: (n) => { const s = new FakeSheet(n); sheets.push(s); return s },
      deleteSheet: (s) => sheets.splice(sheets.indexOf(s), 1),
    }
    const file = {
      access, parent, getParents: () => iter([file.parent]), getSharingAccess: () => file.access,
      updated: 1, getLastUpdated: () => new Date(file.updated),
      makeCopy: (n, folder) => { w.copies.push({ n, folder }); w.addBackup(folder, n, Date.now()) },
    }
    files.set(id, { ss, file })
    return ss
  }
  w.publicFolder = mkFolder('shared folder', 'ANYONE_WITH_LINK')
  w.host = mkSs('questions', 'ANYONE_WITH_LINK', w.publicFolder)
  const toBytes = (buf) => [...buf].map((b) => (b > 127 ? b - 256 : b))
  w.globals = {
    console,
    SpreadsheetApp: {
      getActive: () => w.host, openById: (id) => files.get(id).ss,
      create: (n) => mkSs(n, w.newFileAccess, w.root),
    },
    DriveApp: {
      Access: { PRIVATE: 'PRIVATE' }, getRootFolder: () => w.root,
      getFileById: (id) => files.get(id).file,
    },
    PropertiesService: { getScriptProperties: () => ({
      getProperty: (k) => props.get(k) ?? null, setProperty: (k, v) => props.set(k, v), deleteProperty: (k) => props.delete(k),
    }) },
    LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
    Logger: { log: (f, ...a) => { let i = 0; logs.push(String(f).replace(/%s/g, () => String(a[i++]))) } },
    Session: { getScriptTimeZone: () => 'Asia/Taipei' },
    ScriptApp: { getProjectTriggers: () => [], newTrigger: () => ({ timeBased: () => ({ after: () => ({ create() {} }), everyHours: () => ({ create() {} }) }) }) },
    ContentService: { MimeType: { JSON: 1 }, createTextOutput: (t) => ({ setMimeType: () => JSON.parse(t) }) },
    Utilities: {
      getUuid: randomUUID, DigestAlgorithm: { SHA_256: 1 }, Charset: { UTF_8: 1 },
      computeDigest: (_, s) => toBytes(createHash('sha256').update(s).digest()),
      computeHmacSha256Signature: (s, k) => toBytes(createHmac('sha256', k).update(s).digest()),
      base64EncodeWebSafe: (s) => Buffer.from(s).toString('base64url'),
      base64DecodeWebSafe: (s) => Buffer.from(s, 'base64url'),
      newBlob: (b) => ({ getDataAsString: () => b.toString() }),
      formatDate: (d) => d.toISOString().slice(0, 10),
    },
  }
  return w
}

function load(w, code = NEW) {
  const ctx = vm.createContext({ ...w.globals })
  vm.runInContext(code, ctx)
  return {
    run: (fn, ...a) => ctx[fn](...a),
    post: (op, body = {}) => ctx.doPost({ postData: { contents: JSON.stringify({ op, ...body }) } }),
    get: (op, params = {}) => ctx.doGet({ parameter: { op, ...params } }),
  }
}

const exam = (id, finished = true) => ({
  id, startedAt: '2026-12-01T00:00:00Z', finishedAt: finished ? '2026-12-01T01:00:00Z' : null,
  questionIds: ['q1'], answers: { q1: { choice: 'A', correct: true } },
})

// The public layout exactly as older versions wrote it.
function legacy(w) {
  const row = (u, role, pw) => {
    const salt = randomUUID()
    return [u, u, role, salt, createHash('sha256').update(salt + pw).digest('hex'), '2026-01-01T00:00:00Z']
  }
  const add = (name, rows) => { const s = w.host.insertSheet(name); rows.forEach((r) => s.appendRow(r)); return s }
  add('questions', [['Q', 'A']])
  add('_users', [['username'], row('admin', 'admin', 'old-admin'), row('amy', 'user', 'old-amy')])
  add('_progress', [['username', 'updatedAt', 'snapshot'],
    ['amy', '2026-12-01T00:00:00Z', JSON.stringify({ version: 2, knownIds: ['q9'] })]])
  add('_exams', [['username'], ...Array.from({ length: 30 }, (_, i) =>
    ['amy', 'e' + i, '2026-12-01T00:00:00Z', '2026-12-01T01:00:00Z', 1, 1, '{}', '["q1"]', '{}', 0, 0])])
}
const tabs = (w) => w.host.sheets.map((s) => s.name)
const passwords = (w) => Object.fromEntries([...w.logs.join('\n').matchAll(/^(\S+) {2}-> {2}(\S+)$/gm)].map((m) => [m[1], m[2]]))

test('fresh install keeps accounts out of the question sheet', () => {
  const w = world()
  w.host.insertSheet('questions')
  const app = load(w)
  app.run('seedAdmin')
  const { token } = app.post('login', { username: 'admin', password: 'CHANGE_ME_NOW' })
  assert.ok(token)
  assert.equal(app.post('adminUpsertUser', { token, username: 'amy', password: 'abcd' }).ok, true)
  const amy = app.post('login', { username: 'amy', password: 'abcd' })
  assert.equal(app.post('putExam', { token: amy.token, exam: exam('e1') }).ok, true)
  assert.equal(app.get('getAll', { token: amy.token }).exams.length, 1)
  assert.deepEqual(tabs(w), ['questions'])
})

test('before setup the backend fails instead of creating public tabs', () => {
  const w = world()
  const app = load(w)
  assert.match(app.post('login', { username: 'a', password: 'b' }).error, /private data store not set up/)
  assert.deepEqual(tabs(w), [])
})

test('migration keeps history, empties the public sheet, voids passwords and sessions', () => {
  const w = world()
  legacy(w)
  const app = load(w)
  app.run('migrate1_copyToPrivateStore')
  assert.ok(tabs(w).includes('_users'), 'step 1 deletes nothing')
  const before = app.post('login', { username: 'amy', password: 'old-amy' })
  assert.ok(before.token, 'old password works until step 3')

  app.run('migrate2_removePublicTabs')
  assert.deepEqual(tabs(w), ['questions'])

  app.run('migrate3_resetAllPasswords')
  assert.equal(app.post('login', { username: 'amy', password: 'old-amy' }).error, 'invalid credentials')
  assert.equal(app.get('getAll', { token: before.token }).error, 'unauthorized')
  const pw = passwords(w)
  assert.deepEqual(Object.keys(pw), ['admin', 'amy'])
  const amy = app.post('login', { username: 'amy', password: pw.amy })
  const all = app.get('getAll', { token: amy.token })
  assert.equal(all.exams.length, 30)
  assert.deepEqual(all.progress.knownIds, ['q9'])
  assert.equal(app.post('login', { username: 'admin', password: pw.admin }).role, 'admin')
})

test('writes made between step 1 and step 2 are not lost, and steps can be repeated', () => {
  const w = world()
  legacy(w)
  const app = load(w)
  app.run('migrate1_copyToPrivateStore')
  app.run('migrate1_copyToPrivateStore')
  w.host.getSheetByName('_exams').appendRow(['amy', 'late', '2026-12-02T00:00:00Z', '2026-12-02T01:00:00Z', 1, 1, '{}', '[]', '{}', 0, 0])
  const p = w.host.getSheetByName('_progress').rows[1]
  p[1] = new Date('2026-12-02T00:00:00Z')
  p[2] = JSON.stringify({ version: 2, knownIds: ['new'] })
  app.run('migrate2_removePublicTabs')
  app.run('migrate2_removePublicTabs')
  const { token } = app.post('login', { username: 'amy', password: 'old-amy' })
  const all = app.get('getAll', { token })
  assert.equal(all.exams.length, 31)
  assert.deepEqual(all.progress.knownIds, ['new'])
})

test('refuses to store accounts in a spreadsheet shared by link', () => {
  const w = world()
  legacy(w)
  w.newFileAccess = 'ANYONE_WITH_LINK'
  assert.throws(() => load(w).run('migrate1_copyToPrivateStore'), /shared by link/)

  const w2 = world()
  legacy(w2)
  const app = load(w2)
  app.run('migrate1_copyToPrivateStore')
  w2.files.get(w2.props.get('DATA_SPREADSHEET_ID')).file.access = 'ANYONE_WITH_LINK'
  assert.throws(() => app.run('migrate2_removePublicTabs'), /shared by link/)
  assert.ok(tabs(w2).includes('_users'), 'nothing deleted')
})

test('backups cover both files and land in a private folder', () => {
  const w = world()
  legacy(w)
  const app = load(w)
  app.run('migrate1_copyToPrivateStore')
  app.run('runHourlyBackup')
  assert.deepEqual(w.copies.map((c) => c.n.split(' ')[2]), ['data', 'questions'])
  assert.ok(w.copies.every((c) => c.folder.access === 'PRIVATE'))
})

test('an idle site is not copied again, a changed file is', () => {
  const w = world()
  legacy(w)
  const app = load(w)
  app.run('migrate1_copyToPrivateStore')
  for (let i = 0; i < 24; i++) app.run('runHourlyBackup')
  assert.equal(w.copies.length, 2)
  w.files.get(w.props.get('DATA_SPREADSHEET_ID')).file.updated = 2
  app.run('runHourlyBackup')
  assert.deepEqual(w.copies.slice(2).map((c) => c.n.split(' ')[2]), ['data'])
  const folder = w.copies[0].folder
  folder.files = []
  app.run('runHourlyBackup')
  assert.equal(folder.files.length, 2, 'deleted backups are made again')
})

test('retention: a day of hourly copies, a month of daily ones, never the last one', () => {
  const w = world()
  legacy(w)
  const app = load(w)
  app.run('migrate1_copyToPrivateStore')
  app.run('runHourlyBackup')
  const folder = w.copies[0].folder
  const H = 3600e3
  folder.files = []
  for (let h = 1; h <= 60 * 24; h++) w.addBackup(folder, `Juliet backup data h${h}`, Date.now() - h * H)
  w.addBackup(folder, 'Juliet backup questions only', Date.now() - 90 * 24 * H)
  app.run('runHourlyBackup')
  const names = folder.files.map((f) => f.getName())
  assert.ok(names.includes('Juliet backup questions only'))
  const data = names.filter((n) => n.includes('data'))
  assert.ok(data.length >= 50 && data.length <= 56, `kept ${data.length}`)
})
