/**
 * Juliet 模擬考 backend (Google Apps Script).
 *
 * Provides login, password management, and per-user progress sync.
 *
 * The host spreadsheet holds the QUESTIONS and must be readable by anyone
 * with the link, because the site build downloads it. Accounts therefore
 * live in a SEPARATE spreadsheet that only the owner can open:
 *
 *   _users     : username | displayName | role | salt | passwordHash | updatedAt
 *   _progress  : username | updatedAt    | snapshot
 *   _exams     : one row per finished exam
 *
 * Never put these tabs in the question sheet. "Hidden" is a display
 * setting, not a permission: anyone who can view a spreadsheet can copy or
 * download all of it, hidden tabs included.
 *
 * Setup (one-off):
 *   1. Open the sheet → Extensions → Apps Script.
 *   2. Replace Code.gs with this file. Save.
 *   3. In the function dropdown choose `seedAdmin` and set the password
 *      inline below, then run it once. (You can rerun to reset the admin pw.)
 *      The private spreadsheet is created on this first run.
 *      Upgrading an older install? See MIGRATION.md instead.
 *   4. Deploy → New deployment → Web app.
 *        Execute as: Me.   Who has access: Anyone with the link.
 *   5. Copy the URL into your GitHub repo secret `SYNC_URL`.
 *
 * Tokens are stateless HMACs over `username|role|expiresAt`, signed by a
 * SCRIPT_SECRET auto-generated and stored in script properties on first use.
 */

const USERS_SHEET = '_users';
const PROGRESS_SHEET = '_progress';
const EXAMS_SHEET = '_exams';
const TOKEN_TTL_MS = 180 * 24 * 60 * 60 * 1000; // 180 days

// Tokens keep working this long PAST their stated expiry.
//
// The frontend never checks a token's expiry — it treats "a token string
// exists in localStorage" as "logged in" — so an expired token produced a
// silently broken app: every sync call returned `unauthorized`, sync.js
// swallowed it into a console.warn, and the user kept practising with
// their progress landing only in localStorage. That is how one user lost
// 78 days of cloud sync without any visible symptom.
//
// The grace window keeps already-issued tokens valid so affected users
// recover without logging out (logging out is what risks their
// localStorage-only history). Signatures are still verified, so this only
// extends lifetime — it does not weaken authentication. Shorten it once
// the frontend detects expiry and prompts for re-login.
const TOKEN_GRACE_MS = 365 * 24 * 60 * 60 * 1000; // 365 days

// Script property holding the id of the private accounts spreadsheet.
const DATA_ID_PROP = 'DATA_SPREADSHEET_ID';
const DATA_FILE_NAME = 'Juliet private data (do not share)';

const USERS_HEADERS = ['username', 'displayName', 'role', 'salt', 'passwordHash', 'updatedAt'];
const PROGRESS_HEADERS = ['username', 'updatedAt', 'snapshot'];
const EXAMS_HEADERS = [
  'username', 'examId', 'startedAt', 'finishedAt',
  'questionCount', 'correctCount',
  'settings', 'questionIds', 'answers',
  'wrongIncluded', 'wrongPoolSize',
];

// =====================================================================
// Manual setup helpers — run from the Apps Script editor, not via web.
// =====================================================================

/** One-shot admin bootstrap. Edit the password, choose this in the function
 *  dropdown, click Run. Re-running with a new password resets it. */
function seedAdmin() {
  const username = 'admin';
  const password = 'CHANGE_ME_NOW';   // <-- edit, run once, then edit back
  const displayName = 'Administrator';
  ensureDataStore_();
  upsertUser_(username, displayName, 'admin', password);
  Logger.log('Admin seeded: %s', username);
}

/** Convenience: list users to the Apps Script log. */
function listUsersLog() {
  const sh = sheet_(USERS_SHEET, USERS_HEADERS);
  const data = sh.getDataRange().getValues();
  for (let i = 1; i < data.length; i++) {
    Logger.log('%s (%s) role=%s updated=%s', data[i][0], data[i][1], data[i][2], data[i][5]);
  }
}

// =====================================================================
// Migration: move accounts out of the public question sheet
// =====================================================================
//
// Older versions kept _users / _progress / _exams as hidden tabs in the
// question sheet. Run these from the editor in order; MIGRATION.md has the
// full walkthrough. Every step is safe to run again.

/** Step 1. Copies accounts, progress and exams to the private spreadsheet.
 *  Deletes nothing, so the live site keeps working meanwhile. */
function migrate1_copyToPrivateStore() {
  withLock_(function () {
    ensureDataStore_();
    const n = copyPublicTabs_();
    Logger.log('Copied: %s users, %s progress rows, %s exams', n.users, n.progress, n.exams);
    Logger.log('Private spreadsheet: %s', dataSpreadsheet_().getUrl());
    Logger.log('NEXT: Deploy > Manage deployments > Edit > New version. Then run migrate2_removePublicTabs.');
  });
}

/** Step 2. Run only after the new version is deployed. Picks up anything
 *  written since step 1, checks every row arrived, then deletes the tabs. */
function migrate2_removePublicTabs() {
  withLock_(function () {
    assertPrivate_(DriveApp.getFileById(dataSpreadsheet_().getId()), 'private spreadsheet');
    copyPublicTabs_();
    const missing = missingInPrivate_();
    if (missing.length) {
      throw new Error('Nothing deleted. Rows missing from the private copy: ' + missing.slice(0, 5).join(', '));
    }
    const host = SpreadsheetApp.getActive();
    [USERS_SHEET, PROGRESS_SHEET, EXAMS_SHEET].forEach(function (name) {
      const sh = host.getSheetByName(name);
      if (sh) { host.deleteSheet(sh); Logger.log('Deleted public tab %s', name); }
    });
    logOldBackups_();
    Logger.log('NEXT: run migrate3_resetAllPasswords.');
  });
}

/** Step 3. The old hashes were downloadable, so treat every old password as
 *  known. Issues a random one per user and signs everyone out. */
function migrate3_resetAllPasswords() {
  withLock_(function () {
    const data = sheet_(USERS_SHEET, USERS_HEADERS).getDataRange().getValues();
    const lines = [];
    for (let i = 1; i < data.length; i++) {
      if (!data[i][0]) continue;
      const pw = randomPassword_();
      upsertUser_(data[i][0], data[i][1], data[i][2] || 'user', pw);
      lines.push(data[i][0] + '  ->  ' + pw);
    }
    // Tokens are signed with this secret; dropping it voids all of them.
    PropertiesService.getScriptProperties().deleteProperty('SCRIPT_SECRET');
    Logger.log('New passwords (send each person only their own):\n%s', lines.join('\n'));
  });
}

function randomPassword_() {
  // The first 12 hex digits of a v4 UUID are all random.
  const h = Utilities.getUuid().replace(/-/g, '').slice(0, 12);
  return h.slice(0, 4) + '-' + h.slice(4, 8) + '-' + h.slice(8, 12);
}

function rowsOf_(ss, name) {
  const sh = ss.getSheetByName(name);
  if (!sh || sh.getLastRow() < 2) return [];
  return sh.getDataRange().getValues().slice(1).filter(function (r) { return r[0] !== ''; });
}

/** Merges the public tabs into the private ones. The private copy wins
 *  unless the public row is newer (progress) or finished when ours is not. */
function copyPublicTabs_() {
  const host = SpreadsheetApp.getActive();
  const count = { users: 0, progress: 0, exams: 0 };

  const ush = sheet_(USERS_SHEET, USERS_HEADERS);
  rowsOf_(host, USERS_SHEET).forEach(function (r) {
    if (findRow_(ush, r[0]) > 0) return;
    ush.appendRow(r.slice(0, USERS_HEADERS.length));
    count.users++;
  });

  const psh = sheet_(PROGRESS_SHEET, PROGRESS_HEADERS);
  rowsOf_(host, PROGRESS_SHEET).forEach(function (r) {
    const row = findRow_(psh, r[0]);
    const values = r.slice(0, PROGRESS_HEADERS.length);
    if (row < 0) psh.appendRow(values);
    else if (time_(r[1]) > time_(psh.getRange(row, 2).getValue())) {
      psh.getRange(row, 1, 1, values.length).setValues([values]);
    } else return;
    count.progress++;
  });

  const esh = sheet_(EXAMS_SHEET, EXAMS_HEADERS);
  const at = {};
  esh.getDataRange().getValues().forEach(function (r, i) {
    if (i > 0) at[examKey_(r)] = { row: i + 1, finished: !!r[3] };
  });
  const firstNew = esh.getLastRow() + 1;
  const fresh = [];
  rowsOf_(host, EXAMS_SHEET).forEach(function (r) {
    const have = at[examKey_(r)];
    const values = EXAMS_HEADERS.map(function (_, i) { return r[i] === undefined ? '' : r[i]; });
    if (!have) {
      at[examKey_(r)] = { row: firstNew + fresh.length, finished: !!r[3] };
      fresh.push(values);
    } else if (!have.finished && r[3]) {
      if (have.row >= firstNew) fresh[have.row - firstNew] = values;
      else esh.getRange(have.row, 1, 1, values.length).setValues([values]);
      have.finished = true;
    } else return;
    count.exams++;
  });
  appendRows_(esh, fresh);
  return count;
}

// One write for all rows. appendRow per exam could hit the 6-minute limit.
function appendRows_(sh, rows) {
  if (!rows.length) return;
  const first = sh.getLastRow() + 1;
  const short = first + rows.length - 1 - sh.getMaxRows();
  if (short > 0) sh.insertRowsAfter(sh.getMaxRows(), short);
  sh.getRange(first, 1, rows.length, rows[0].length).setValues(rows);
}

function missingInPrivate_() {
  const host = SpreadsheetApp.getActive();
  const priv = dataSpreadsheet_();
  const out = [];
  [[USERS_SHEET, userKey_], [PROGRESS_SHEET, userKey_], [EXAMS_SHEET, examKey_]].forEach(function (t) {
    const have = new Set(rowsOf_(priv, t[0]).map(t[1]));
    rowsOf_(host, t[0]).forEach(function (r) {
      if (!have.has(t[1](r))) out.push(t[0] + ':' + t[1](r));
    });
  });
  return out;
}

function userKey_(r) { return String(r[0]); }
function examKey_(r) { return JSON.stringify([String(r[0]), String(r[1])]); }

// Sheets may hand an ISO string back as a Date, so compare as numbers.
function time_(v) {
  const t = new Date(v).getTime();
  return isNaN(t) ? 0 : t;
}

/** Backups made before the migration still contain the old hashes. */
function logOldBackups_() {
  const parents = DriveApp.getFileById(SpreadsheetApp.getActive().getId()).getParents();
  const parent = parents.hasNext() ? parents.next() : DriveApp.getRootFolder();
  const it = parent.getFoldersByName(BACKUP_FOLDER_NAME);
  if (!it.hasNext()) return;
  const folder = it.next();
  Logger.log('Old backups still hold the old hashes. Folder: %s  link sharing: %s',
    folder.getUrl(), folder.getSharingAccess());
}

// =====================================================================
// Web entry points
// =====================================================================

function doGet(e) {
  const params = e.parameter || {};
  try {
    if (params.op === 'get')    return json_(handleGetProgress_(params));
    if (params.op === 'getAll') return json_(handleGetAll_(params));
    return json_({ error: 'unknown op' });
  } catch (err) {
    return json_({ error: String(err && err.message || err) });
  }
}

function doPost(e) {
  let body = {};
  try {
    body = JSON.parse(e.postData.contents || '{}');
  } catch (err) {
    return json_({ error: 'bad json' });
  }
  try {
    switch (body.op) {
      case 'login':           return json_(handleLogin_(body));
      case 'changePassword':  return json_(handleChangePassword_(body));
      case 'put':             return json_(handlePutProgress_(body));
      case 'putExam':         return json_(handlePutExam_(body));
      case 'adminListUsers':  return json_(handleAdminListUsers_(body));
      case 'adminUpsertUser': return json_(handleAdminUpsertUser_(body));
      case 'adminDeleteUser': return json_(handleAdminDeleteUser_(body));
      default: return json_({ error: 'unknown op' });
    }
  } catch (err) {
    return json_({ error: String(err && err.message || err) });
  }
}

// =====================================================================
// Op handlers
// =====================================================================

function handleLogin_(body) {
  const username = String(body.username || '').trim();
  const password = String(body.password || '');
  if (!username || !password) return { error: 'missing credentials' };
  const u = findUser_(username);
  if (!u) return { error: 'invalid credentials' };
  if (sha256_(u.salt + password) !== u.passwordHash) {
    return { error: 'invalid credentials' };
  }
  return {
    ok: true,
    token: makeToken_(u.username, u.role),
    username: u.username,
    displayName: u.displayName,
    role: u.role,
  };
}

function handleChangePassword_(body) {
  const session = requireSession_(body);
  const oldPw = String(body.oldPassword || '');
  const newPw = String(body.newPassword || '');
  if (newPw.length < 4) return { error: 'password too short' };
  const u = findUser_(session.username);
  if (!u) return { error: 'user not found' };
  if (sha256_(u.salt + oldPw) !== u.passwordHash) return { error: 'wrong old password' };
  upsertUser_(u.username, u.displayName, u.role, newPw);
  return { ok: true };
}

function handlePutProgress_(body) {
  const session = requireSession_(body);
  const target = String(body.username || session.username);
  if (target !== session.username && session.role !== 'admin') {
    return { error: 'forbidden' };
  }
  let snap = body.snapshot;
  // Defensive: an old client may still post the legacy {exams,questionStats}
  // shape. Migrate it into the new model so we never lose data.
  if (snap && (Array.isArray(snap.exams) || snap.questionStats)) {
    snap = migrateLegacySnapshot_(target, snap);
  }
  withLock_(function () { writeProgressRow_(target, snap); });
  return withFreshToken_(session, { ok: true, updatedAt: new Date().toISOString() });
}

function handlePutExam_(body) {
  const session = requireSession_(body);
  const target = String(body.username || session.username);
  if (target !== session.username && session.role !== 'admin') {
    return { error: 'forbidden' };
  }
  const exam = body.exam;
  if (!exam || !exam.id) return { error: 'missing exam' };
  withLock_(function () { upsertExam_(target, exam); });
  // Fire-and-forget: queue a debounced backup for ~60s from now.
  scheduleOneShotBackup_();
  return withFreshToken_(session, { ok: true });
}

function handleGetProgress_(params) {
  const session = requireSession_({ token: params.token });
  const target = String(params.username || session.username);
  if (target !== session.username && session.role !== 'admin') {
    return { error: 'forbidden' };
  }
  return { snapshot: readProgress_(target) };
}

function handleGetAll_(params) {
  const session = requireSession_({ token: params.token });
  const target = String(params.username || session.username);
  if (target !== session.username && session.role !== 'admin') {
    return { error: 'forbidden' };
  }
  return withFreshToken_(session, {
    progress: readProgress_(target),
    exams: readExams_(target),
  });
}

// =====================================================================
// Progress + exams I/O (with one-shot migration of legacy snapshots)
// =====================================================================

function readProgress_(username) {
  const sh = sheet_(PROGRESS_SHEET, PROGRESS_HEADERS);
  const row = findRow_(sh, username);
  if (row < 0) return null;
  let snap = null;
  try {
    const cell = sh.getRange(row, 3).getValue();
    snap = cell ? JSON.parse(cell) : null;
  } catch (err) {
    return null;
  }
  if (!snap) return null;
  if (Array.isArray(snap.exams) || snap.questionStats) {
    snap = migrateLegacySnapshot_(username, snap);
    writeProgressRow_(username, snap);
  }
  return snap;
}

function writeProgressRow_(username, snap) {
  const sh = sheet_(PROGRESS_SHEET, PROGRESS_HEADERS);
  const row = findRow_(sh, username);
  const ts = new Date().toISOString();
  const blob = JSON.stringify(snap ?? null);
  if (row < 0) sh.appendRow([username, ts, blob]);
  else {
    sh.getRange(row, 2).setValue(ts);
    sh.getRange(row, 3).setValue(blob);
  }
}

function readExams_(username) {
  const sh = sheet_(EXAMS_SHEET, EXAMS_HEADERS);
  const data = sh.getDataRange().getValues();
  const out = [];
  for (let i = 1; i < data.length; i++) {
    if (data[i][0] !== username) continue;
    out.push({
      id: data[i][1],
      startedAt: data[i][2],
      finishedAt: data[i][3] || null,
      questionCount: Number(data[i][4]) || 0,
      correctCount: Number(data[i][5]) || 0,
      settings: parseJson_(data[i][6], {}),
      questionIds: parseJson_(data[i][7], []),
      answers: parseJson_(data[i][8], {}),
      wrongIncluded: Number(data[i][9]) || 0,
      wrongPoolSize: Number(data[i][10]) || 0,
    });
  }
  out.sort(function (a, b) { return a.startedAt < b.startedAt ? -1 : 1; });
  return out;
}

function upsertExam_(username, exam) {
  const sh = sheet_(EXAMS_SHEET, EXAMS_HEADERS);
  const data = sh.getDataRange().getValues();
  let row = -1;
  for (let i = 1; i < data.length; i++) {
    if (data[i][0] === username && data[i][1] === exam.id) { row = i + 1; break; }
  }
  const answers = exam.answers || {};
  let correct = 0;
  for (const k in answers) if (answers[k] && answers[k].correct) correct++;
  const values = [
    username,
    exam.id,
    exam.startedAt || '',
    exam.finishedAt || '',
    (exam.questionIds || []).length,
    correct,
    JSON.stringify(exam.settings || {}),
    JSON.stringify(exam.questionIds || []),
    JSON.stringify(answers),
    Number(exam.wrongIncluded) || 0,
    Number(exam.wrongPoolSize) || 0,
  ];
  if (row < 0) sh.appendRow(values);
  else sh.getRange(row, 1, 1, values.length).setValues([values]);
}

function migrateLegacySnapshot_(username, snap) {
  // 1. Lift exams[] into the _exams sheet (idempotent by examId)
  if (Array.isArray(snap.exams)) {
    const existing = readExamIds_(username);
    for (const ex of snap.exams) {
      if (!ex || !ex.id) continue;
      if (existing.has(ex.id)) continue;
      upsertExam_(username, ex);
      existing.add(ex.id);
    }
  }
  // 2. Convert questionStats[*].knownByUser → knownIds
  let knownIds = Array.isArray(snap.knownIds) ? snap.knownIds.slice() : null;
  if (!knownIds && snap.questionStats) {
    knownIds = [];
    for (const qid in snap.questionStats) {
      const s = snap.questionStats[qid];
      if (s && s.knownByUser) knownIds.push(qid);
    }
  }
  return {
    version: 2,
    settings: snap.settings || {},
    knownIds: knownIds || [],
    activeExam: snap.activeExam || null,
    lastActivityAt: snap.lastActivityAt || null,
  };
}

function readExamIds_(username) {
  const sh = sheet_(EXAMS_SHEET, EXAMS_HEADERS);
  const data = sh.getDataRange().getValues();
  const ids = new Set();
  for (let i = 1; i < data.length; i++) {
    if (data[i][0] === username) ids.add(data[i][1]);
  }
  return ids;
}

function parseJson_(s, dflt) {
  if (s == null || s === '') return dflt;
  try { return JSON.parse(s); } catch (err) { return dflt; }
}

function handleAdminListUsers_(body) {
  const session = requireSession_(body);
  if (session.role !== 'admin') return { error: 'forbidden' };
  const sh = sheet_(USERS_SHEET, USERS_HEADERS);
  const data = sh.getDataRange().getValues();
  const users = [];
  for (let i = 1; i < data.length; i++) {
    if (!data[i][0]) continue;
    users.push({
      username: data[i][0],
      displayName: data[i][1],
      role: data[i][2],
      updatedAt: data[i][5],
    });
  }
  return { users };
}

function handleAdminUpsertUser_(body) {
  const session = requireSession_(body);
  if (session.role !== 'admin') return { error: 'forbidden' };
  const username = String(body.username || '').trim();
  const password = String(body.password || '');
  const displayName = String(body.displayName || username);
  const role = body.role === 'admin' ? 'admin' : 'user';
  if (!username) return { error: 'missing username' };
  if (password && password.length < 4) return { error: 'password too short' };
  const existing = findUser_(username);
  if (!existing && !password) return { error: 'new user requires password' };
  upsertUser_(username, displayName, role, password || null);
  return { ok: true };
}

function handleAdminDeleteUser_(body) {
  const session = requireSession_(body);
  if (session.role !== 'admin') return { error: 'forbidden' };
  const username = String(body.username || '').trim();
  if (!username) return { error: 'missing username' };
  if (username === session.username) return { error: "can't delete self" };
  const sh = sheet_(USERS_SHEET, USERS_HEADERS);
  const row = findRow_(sh, username);
  if (row > 0) sh.deleteRow(row);
  // Clean up progress + exams too.
  const psh = sheet_(PROGRESS_SHEET, PROGRESS_HEADERS);
  const prow = findRow_(psh, username);
  if (prow > 0) psh.deleteRow(prow);
  const esh = sheet_(EXAMS_SHEET, EXAMS_HEADERS);
  const edata = esh.getDataRange().getValues();
  for (let i = edata.length - 1; i >= 1; i--) {
    if (edata[i][0] === username) esh.deleteRow(i + 1);
  }
  return { ok: true };
}

// =====================================================================
// Sheet helpers
// =====================================================================

// The private spreadsheet. Fails loudly when it has not been set up: the
// old fallback of creating the tabs in the host sheet is what exposed them.
function dataSpreadsheet_() {
  const id = PropertiesService.getScriptProperties().getProperty(DATA_ID_PROP);
  if (!id) throw new Error('private data store not set up, see MIGRATION.md');
  return SpreadsheetApp.openById(id);
}

function ensureDataStore_() {
  const props = PropertiesService.getScriptProperties();
  if (props.getProperty(DATA_ID_PROP)) return;
  const ss = SpreadsheetApp.create(DATA_FILE_NAME);
  assertPrivate_(DriveApp.getFileById(ss.getId()), 'private spreadsheet');
  props.setProperty(DATA_ID_PROP, ss.getId());
}

function assertPrivate_(item, label) {
  const access = item.getSharingAccess();
  if (access !== DriveApp.Access.PRIVATE) {
    throw new Error(label + ' is shared by link (' + access + '). Set it to Restricted, then run again.');
  }
}

function sheet_(name, headers) {
  const ss = dataSpreadsheet_();
  let sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    sh.appendRow(headers);
  }
  return sh;
}

function findRow_(sh, key) {
  const col = sh.getRange(1, 1, sh.getLastRow(), 1).getValues();
  for (let i = 1; i < col.length; i++) {
    if (col[i][0] === key) return i + 1; // 1-based
  }
  return -1;
}

function findUser_(username) {
  const sh = sheet_(USERS_SHEET, USERS_HEADERS);
  const row = findRow_(sh, username);
  if (row < 0) return null;
  const v = sh.getRange(row, 1, 1, 6).getValues()[0];
  return {
    row,
    username: v[0],
    displayName: v[1],
    role: v[2] || 'user',
    salt: v[3],
    passwordHash: v[4],
    updatedAt: v[5],
  };
}

function upsertUser_(username, displayName, role, passwordOrNull) {
  const sh = sheet_(USERS_SHEET, USERS_HEADERS);
  const row = findRow_(sh, username);
  const ts = new Date().toISOString();
  if (row < 0) {
    const salt = Utilities.getUuid();
    const hash = sha256_(salt + (passwordOrNull || ''));
    sh.appendRow([username, displayName, role, salt, hash, ts]);
  } else {
    sh.getRange(row, 2).setValue(displayName);
    sh.getRange(row, 3).setValue(role);
    sh.getRange(row, 6).setValue(ts);
    if (passwordOrNull) {
      const salt = Utilities.getUuid();
      const hash = sha256_(salt + passwordOrNull);
      sh.getRange(row, 4).setValue(salt);
      sh.getRange(row, 5).setValue(hash);
    }
  }
}

// =====================================================================
// Crypto + token
// =====================================================================

function scriptSecret_() {
  const props = PropertiesService.getScriptProperties();
  let s = props.getProperty('SCRIPT_SECRET');
  if (!s) {
    s = Utilities.getUuid() + Utilities.getUuid();
    props.setProperty('SCRIPT_SECRET', s);
  }
  return s;
}

function sha256_(s) {
  const raw = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, s, Utilities.Charset.UTF_8);
  return bytesToHex_(raw);
}

function hmacHex_(s, key) {
  const raw = Utilities.computeHmacSha256Signature(s, key);
  return bytesToHex_(raw);
}

function bytesToHex_(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i] & 0xff;
    out += (b < 16 ? '0' : '') + b.toString(16);
  }
  return out;
}

function makeToken_(username, role) {
  const exp = Date.now() + TOKEN_TTL_MS;
  const payload = `${username}|${role}|${exp}`;
  const sig = hmacHex_(payload, scriptSecret_());
  return Utilities.base64EncodeWebSafe(`${payload}|${sig}`).replace(/=+$/, '');
}

function verifyToken_(token) {
  if (!token) return null;
  let raw;
  try {
    raw = Utilities.newBlob(Utilities.base64DecodeWebSafe(token)).getDataAsString();
  } catch (err) {
    return null;
  }
  const parts = raw.split('|');
  if (parts.length !== 4) return null;
  const [username, role, expStr, sig] = parts;
  const expected = hmacHex_(`${username}|${role}|${expStr}`, scriptSecret_());
  if (sig !== expected) return null;
  if (Number(expStr) + TOKEN_GRACE_MS < Date.now()) return null;
  return { username, role };
}

// Every authenticated response carries a fresh token, so an account in
// regular use never lapses. Only a genuinely idle account reaches the
// expiry check, and that one gets told to log in again.
function withFreshToken_(session, result) {
  if (result && !result.error) {
    result.token = makeToken_(session.username, session.role);
  }
  return result;
}

// Serialises writes to the shared sheets. A recovery run replays every
// exam a client has queued, and two of those interleaving on one sheet
// is how you get duplicated or dropped rows.
function withLock_(fn) {
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(20000);
  } catch (err) {
    throw new Error('busy, try again');
  }
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

function requireSession_(body) {
  const session = verifyToken_(body && body.token);
  if (!session) throw new Error('unauthorized');
  return session;
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(
    ContentService.MimeType.JSON,
  );
}

// =====================================================================
// Backup: hourly cron + post-submit one-shot, only when something changed
// =====================================================================
//
// Setup (one-shot, from Apps Script editor):
//   1. Choose `setupBackupTrigger` from the function dropdown → Run.
//      That installs an hourly time trigger that runs runHourlyBackup.
//   2. The first time it (or runOneShotBackup) runs Drive permissions
//      will be requested — accept them.
//
// Each backup copies two files: the private accounts ("data") and the
// question sheet ("questions"), named
//   "Juliet backup data YYYY-MM-DDTHH-mm-ss-sssZ (reason)"
// into a folder called "Juliet Backups" next to the private spreadsheet.
// A file that has not changed since its last backup is skipped. Trashed
// copies still use Drive storage for 30 days, so copying an idle site every
// hour would keep about 1,400 useless files around.
// See pruneOldBackups_ for how long copies are kept.

const BACKUP_FOLDER_NAME = 'Juliet Backups';
// 24h of backups is no use against a fault that stayed invisible for 78
// days. Hourly copies are kept for a day, then one per day for a month.
const BACKUP_RETENTION_MS = 24 * 60 * 60 * 1000;
const BACKUP_DAILY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const ONESHOT_HANDLER = 'runOneShotBackup';
const HOURLY_HANDLER = 'runHourlyBackup';

function setupBackupTrigger() {
  for (const t of ScriptApp.getProjectTriggers()) {
    if (t.getHandlerFunction() === HOURLY_HANDLER) ScriptApp.deleteTrigger(t);
  }
  ScriptApp.newTrigger(HOURLY_HANDLER).timeBased().everyHours(1).create();
  Logger.log('Hourly backup trigger installed.');
}

function runHourlyBackup() {
  runBackup_('hourly');
}

function runOneShotBackup() {
  // Self-clean so a future submit can schedule another.
  for (const t of ScriptApp.getProjectTriggers()) {
    if (t.getHandlerFunction() === ONESHOT_HANDLER) ScriptApp.deleteTrigger(t);
  }
  runBackup_('post-submit');
}

// Called from handlePutExam_. Schedules a single backup ~60s out and
// debounces against bursts of submits — at most one one-shot is queued
// at a time, so multiple consecutive submits coalesce into one backup.
function scheduleOneShotBackup_() {
  for (const t of ScriptApp.getProjectTriggers()) {
    if (t.getHandlerFunction() === ONESHOT_HANDLER) return;
  }
  try {
    ScriptApp.newTrigger(ONESHOT_HANDLER).timeBased().after(60 * 1000).create();
  } catch (err) {
    // Trigger quota exceeded or similar — just log; hourly will catch up.
    Logger.log('schedule one-shot backup failed: %s', err);
  }
}

function runBackup_(reason) {
  try {
    const folder = backupsFolder_();
    const suffix = new Date().toISOString().replace(/[:.]/g, '-') + ' (' + (reason || 'manual') + ')';
    const copied = ['data', 'questions'].filter(function (kind) {
      const ss = kind === 'data' ? dataSpreadsheet_() : SpreadsheetApp.getActive();
      return backupIfChanged_(kind, DriveApp.getFileById(ss.getId()), folder, suffix);
    });
    pruneOldBackups_(folder);
    Logger.log('Backup OK: %s', copied.length ? copied.join(' + ') + ' ' + suffix : 'nothing changed');
  } catch (err) {
    Logger.log('Backup failed: %s', err);
  }
}

function backupIfChanged_(kind, file, folder, suffix) {
  const props = PropertiesService.getScriptProperties();
  const key = 'BACKED_UP_' + kind;
  // Read before copying, so an edit made during the copy is caught next time.
  const updated = String(file.getLastUpdated().getTime());
  if (props.getProperty(key) === updated && hasBackup_(folder, kind)) return false;
  file.makeCopy('Juliet backup ' + kind + ' ' + suffix, folder);
  props.setProperty(key, updated);
  return true;
}

function backupKind_(name) {
  return name.indexOf('Juliet backup questions ') === 0 ? 'questions' : 'data';
}

function hasBackup_(folder, kind) {
  const files = folder.getFiles();
  while (files.hasNext()) {
    const name = files.next().getName();
    if (name.indexOf('Juliet backup ' + kind + ' ') === 0) return true;
  }
  return false;
}

function backupsFolder_() {
  // Next to the private file, not the question sheet: that one may sit in
  // a folder shared by link, and new files inherit the folder's sharing.
  const parents = DriveApp.getFileById(dataSpreadsheet_().getId()).getParents();
  const parent = parents.hasNext() ? parents.next() : DriveApp.getRootFolder();
  const it = parent.getFoldersByName(BACKUP_FOLDER_NAME);
  const folder = it.hasNext() ? it.next() : parent.createFolder(BACKUP_FOLDER_NAME);
  assertPrivate_(folder, 'backup folder');
  return folder;
}

function pruneOldBackups_(folder) {
  const now = Date.now();
  const byKind = { data: [], questions: [] };
  const files = folder.getFiles();
  while (files.hasNext()) {
    const f = files.next();
    if (f.getName().indexOf('Juliet backup ') !== 0) continue;
    byKind[backupKind_(f.getName())].push({ file: f, t: f.getDateCreated().getTime() });
  }
  Object.keys(byKind).forEach(function (kind) {
    const list = byKind[kind].sort(function (a, b) { return a.t - b.t; });
    // The newest copy is never removed, whatever its age. An unchanged file
    // gets no new backups, so age alone would end up deleting the only one.
    list.pop();
    // Past the hourly window keep the first backup of each day, so a month
    // of daily restore points survives without unbounded growth.
    const keptDays = {};
    list.forEach(function (b) {
      if (b.t >= now - BACKUP_RETENTION_MS) return;
      const day = Utilities.formatDate(new Date(b.t), Session.getScriptTimeZone(), 'yyyy-MM-dd');
      if (b.t < now - BACKUP_DAILY_RETENTION_MS || keptDays[day]) b.file.setTrashed(true);
      else keptDays[day] = true;
    });
  });
}
