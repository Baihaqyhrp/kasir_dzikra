  /* ======================================================
    APPS SCRIPT - KASIR DZIKRA SPORT CENTER
    Cloud store: snapshot per hari/katalog dan log operasi
    idempotent pada spreadsheet yang sama.
    Sheet "Data Kasir" tetap dipakai untuk ekspor rekap.
    Akun disiapkan lewat Script Properties dan
    setupEmployeeAccounts() sebelum deployment.
    ====================================================== */

  const SHEET_NAME = 'Data Kasir';
  const SCRIPT_PROP_SPREADSHEET_ID = 'KASIR_TARGET_SPREADSHEET_ID';
  const CLOUD_DATA_NAME = 'Kasir Cloud Data';
  const CLOUD_OPS_NAME = 'Kasir Cloud Operations';
  const AUTH_SECRET_PROP = 'KASIR_AUTH_SECRET';
  const USERS_PROP = 'KASIR_USERS';
  const INITIAL_USERS_PROP = 'KASIR_INITIAL_USERS';

  function getSpreadsheetIdFromValue(value) {
    if (!value) return '';
    const raw = String(value).trim();
    if (/^https?:\/\/script\.google\.com\/macros\/s\/[a-zA-Z0-9_-]+\/exec$/i.test(raw)) return '';
    if (/^AKfycb[a-zA-Z0-9_-]+$/i.test(raw)) return '';
    const docsMatch = raw.match(/https?:\/\/docs\.google\.com\/spreadsheets\/d\/([^/\s?#]+)/i);
    if (docsMatch) return docsMatch[1];
    const genericMatch = raw.match(/\/d\/([^/\s?#]+)/i);
    if (genericMatch) return genericMatch[1];
    return /^[a-zA-Z0-9-_]{20,}$/.test(raw) ? raw : '';
  }

  function getOrCreateSpreadsheet_(spreadsheetIdOrUrl) {
    const props = PropertiesService.getScriptProperties();
    const explicitId = getSpreadsheetIdFromValue(spreadsheetIdOrUrl);
    if (explicitId) {
      try {
        return SpreadsheetApp.openById(explicitId);
      } catch (err) {
        throw new Error('Tidak dapat membuka spreadsheet target: ' + err.message);
      }
    }

    const storedId = props.getProperty(SCRIPT_PROP_SPREADSHEET_ID);
    if (storedId) {
      try {
        return SpreadsheetApp.openById(storedId);
      } catch (_) {}
    }

    try {
      const active = SpreadsheetApp.getActiveSpreadsheet();
      if (active) {
        props.setProperty(SCRIPT_PROP_SPREADSHEET_ID, active.getId());
        return active;
      }
    } catch (_) {}

    const created = SpreadsheetApp.create('Kasir Dzikra Data');
    props.setProperty(SCRIPT_PROP_SPREADSHEET_ID, created.getId());
    return created;
  }

  function getOrCreateSheet_(spreadsheetIdOrUrl) {
    const ss = getOrCreateSpreadsheet_(spreadsheetIdOrUrl);
    if (!ss) {
      throw new Error('Tidak bisa membuka atau membuat spreadsheet tujuan.');
    }
    let sheet = ss.getSheetByName(SHEET_NAME);
    if (!sheet) {
      sheet = ss.insertSheet(SHEET_NAME);
    }
    if (sheet.getLastRow() === 0) {
      sheet.appendRow(HEADER);
      sheet.setFrozenRows(1);
      sheet.getRange(1, 1, 1, HEADER.length).setFontWeight('bold');
    }
    return sheet;
  }

  const HEADER = [
    'Tanggal',
    'Futsal Depan',
    'Futsal Belakang',
    'Badminton',
    'Total Booking',
    'Total GOR',
    'Total Minuman',
    'Total Pemasukan',
    'Total Pengeluaran',
    'Laba Bersih',
    'Upload Shift',
    'Waktu Upload'
  ];

  function getSheet_() {
    return getOrCreateSheet_();
  }

  /* Cari baris berdasarkan kombinasi Tanggal+Jenis+ID (untuk upsert).
    Untuk baris "Rekap" (tanpa ID), dicocokkan hanya via Tanggal+Jenis. */
  function cariBarisIndex_(sheet, tanggal, jenis, id) {
    const data = sheet.getDataRange().getValues();
    for (let i = 1; i < data.length; i++) {
      const row = data[i];
      if (row[0] === tanggal && row[1] === jenis) {
        if (jenis === 'Rekap') return i + 1;
        if (row[2] === id) return i + 1;
      }
    }
    return -1;
  }

  function tulisBaris_(sheet, rowIndex, values) {
    if (rowIndex === -1) {
      sheet.appendRow(values);
    } else {
      sheet.getRange(rowIndex, 1, 1, values.length).setValues([values]);
    }
  }

  function setCorsHeaders_(output) {
    return output;
  }

  function jsonResponse_(value) {
    return setCorsHeaders_(ContentService.createTextOutput(JSON.stringify(value)))
      .setMimeType(ContentService.MimeType.JSON);
  }

  function hashPassword_(password, salt, secret) {
    const bytes = Utilities.computeHmacSha256Signature(String(salt) + '\n' + String(password), secret);
    return Utilities.base64EncodeWebSafe(bytes);
  }

  function constantTimeEquals_(left, right) {
    const a = String(left || '');
    const b = String(right || '');
    let difference = a.length ^ b.length;
    const length = Math.max(a.length, b.length);
    for (let i = 0; i < length; i++) {
      difference |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
    }
    return difference === 0;
  }

  function setupEmployeeAccounts() {
    const props = PropertiesService.getScriptProperties();
    if (props.getProperty(USERS_PROP)) throw new Error('Akun sudah disiapkan. Hapus KASIR_USERS terlebih dahulu untuk mengatur ulang.');
    const raw = props.getProperty(INITIAL_USERS_PROP);
    if (!raw) throw new Error('Isi Script Property KASIR_INITIAL_USERS terlebih dahulu.');

    const initialUsers = JSON.parse(raw);
    if (!Array.isArray(initialUsers) || !initialUsers.length) throw new Error('Daftar karyawan harus berupa array yang tidak kosong.');
    const secret = Utilities.getUuid() + Utilities.getUuid() + Utilities.getUuid();
    const users = {};
    initialUsers.forEach(user => {
      const username = String(user.username || '').trim().toLowerCase();
      const password = String(user.password || '');
      const nama = String(user.nama || '').trim();
      if (!/^[a-z0-9._-]{3,40}$/.test(username) || password.length < 9 || !nama) {
        throw new Error('Setiap akun perlu username valid, nama, dan password minimal 9 karakter.');
      }
      if (users[username]) throw new Error('Username duplikat: ' + username);
      const salt = Utilities.getUuid();
      users[username] = { nama: nama, salt: salt, hash: hashPassword_(password, salt, secret) };
    });

    props.setProperty(AUTH_SECRET_PROP, secret);
    props.setProperty(USERS_PROP, JSON.stringify(users));
    props.deleteProperty(INITIAL_USERS_PROP);
    return 'Akun karyawan berhasil disiapkan. Hapus deployment lama dan deploy versi baru.';
  }

  function loginEmployee_(usernameValue, passwordValue) {
    const props = PropertiesService.getScriptProperties();
    const secret = props.getProperty(AUTH_SECRET_PROP);
    const users = JSON.parse(props.getProperty(USERS_PROP) || '{}');
    const username = String(usernameValue || '').trim().toLowerCase();
    const cache = CacheService.getScriptCache();
    const throttleKey = 'login-failures:' + Utilities.base64EncodeWebSafe(username);
    const failures = Number(cache.get(throttleKey) || 0);
    if (failures >= 5) throw new Error('Terlalu banyak percobaan login. Coba lagi dalam 15 menit.');
    const user = users[username];
    if (!secret || !user || !constantTimeEquals_(hashPassword_(passwordValue, user.salt, secret), user.hash)) {
      cache.put(throttleKey, String(failures + 1), 900);
      throw new Error('Username atau password salah.');
    }
    cache.remove(throttleKey);

    const claims = { username: username, nama: user.nama, exp: Date.now() + 8 * 60 * 60 * 1000, nonce: Utilities.getUuid() };
    const encoded = Utilities.base64EncodeWebSafe(JSON.stringify(claims));
    const signature = Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(encoded, secret));
    return { token: encoded + '.' + signature, user: { username: username, nama: user.nama }, expiresAt: claims.exp };
  }

  function verifyToken_(token) {
    const parts = String(token || '').split('.');
    const props = PropertiesService.getScriptProperties();
    const secret = props.getProperty(AUTH_SECRET_PROP);
    if (parts.length !== 2 || !secret) throw new Error('Sesi login tidak valid. Silakan login kembali.');
    const signature = Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(parts[0], secret));
    if (!constantTimeEquals_(signature, parts[1])) throw new Error('Sesi login tidak valid. Silakan login kembali.');

    let claims;
    try {
      claims = JSON.parse(Utilities.newBlob(Utilities.base64DecodeWebSafe(parts[0])).getDataAsString());
    } catch (_) {
      throw new Error('Sesi login tidak valid. Silakan login kembali.');
    }
    const users = JSON.parse(props.getProperty(USERS_PROP) || '{}');
    if (!claims.username || !users[claims.username] || Number(claims.exp) < Date.now()) {
      throw new Error('Sesi login sudah berakhir. Silakan login kembali.');
    }
    return { username: claims.username, nama: users[claims.username].nama };
  }

  function getCloudSheet_(name, headers) {
    const ss = getOrCreateSpreadsheet_();
    let sheet = ss.getSheetByName(name);
    if (!sheet) sheet = ss.insertSheet(name);
    if (sheet.getLastRow() === 0) {
      sheet.appendRow(headers);
      sheet.setFrozenRows(1);
      sheet.getRange(1, 1, 1, headers.length).setFontWeight('bold');
    }
    return sheet;
  }

  function findCloudRow_(sheet, key) {
    if (sheet.getLastRow() < 2) return -1;
    const match = sheet.getRange(2, 1, sheet.getLastRow() - 1, 1)
      .createTextFinder(String(key)).matchEntireCell(true).findNext();
    return match ? match.getRow() : -1;
  }

  function readCloudValue_(sheet, key, fallback) {
    const rowIndex = findCloudRow_(sheet, key);
    if (rowIndex < 0) return fallback;
    try { return JSON.parse(String(sheet.getRange(rowIndex, 2).getValue() || '')); } catch (_) { return fallback; }
  }

  function writeCloudValue_(sheet, key, value, actor) {
    const rowIndex = findCloudRow_(sheet, key);
    const currentVersion = rowIndex < 0 ? 0 : Number(sheet.getRange(rowIndex, 5).getValue()) || 0;
    const row = [key, JSON.stringify(value), new Date(), actor.nama, currentVersion + 1];
    if (row[1].length > 45000) throw new Error('Data terlalu besar untuk satu tanggal.');
    if (rowIndex < 0) sheet.appendRow(row);
    else sheet.getRange(rowIndex, 1, 1, row.length).setValues([row]);
  }

  function readCloudState_(date) {
    const opsSheet = getCloudSheet_(CLOUD_OPS_NAME, ['Operation ID', 'Waktu Server', 'Karyawan', 'Tanggal', 'Koleksi', 'Record ID', 'Aksi', 'Payload JSON']);
    const state = { lapangan: [], minuman: [], data: {} };
    if (date) state.data[date] = { transaksi: [], pengeluaran: [], minuman: [] };

    const lastRow = opsSheet.getLastRow();
    if (lastRow < 2) return state;
    const values = opsSheet.getRange(2, 1, lastRow - 1, 8).getValues();
    values.forEach(row => {
      const operationDate = String(row[3] || '');
      const collection = String(row[4] || '');
      const recordId = String(row[5] || '');
      const action = String(row[6] || '');
      let record = null;
      if (action === 'put') {
        try { record = JSON.parse(String(row[7] || '{}')); } catch (_) { record = null; }
      }

      if (collection === 'lapangan' || collection === 'minumanMaster') {
        const target = collection === 'lapangan' ? state.lapangan : state.minuman;
        const index = target.findIndex(item => String(item.id) === recordId);
        if (action === 'delete' && index >= 0) target.splice(index, 1);
        if (action === 'put' && record) {
          record.id = recordId;
          if (index >= 0) target[index] = record;
          else target.push(record);
        }
        return;
      }

      if (!date || operationDate !== date) return;
      if (!state.data[operationDate]) state.data[operationDate] = { transaksi: [], pengeluaran: [], minuman: [] };
      const target = state.data[operationDate][collection];
      if (!Array.isArray(target)) return;
      const index = target.findIndex(item => String(item.id) === recordId);
      if (action === 'delete' && index >= 0) target.splice(index, 1);
      if (action === 'put' && record) {
        record.id = recordId;
        if (index >= 0) target[index] = record;
        else target.push(record);
      }
    });
    return state;
  }

  function commitCloudChanges_(changes, actor, insertOnly) {
    if (!Array.isArray(changes) || changes.length > 500) throw new Error('Jumlah perubahan tidak valid.');
    const lock = LockService.getScriptLock();
    if (!lock.tryLock(10000)) throw new Error('Database sedang menerima banyak perubahan. Coba lagi sebentar lagi.');
    try {
      const opsSheet = getCloudSheet_(CLOUD_OPS_NAME, ['Operation ID', 'Waktu Server', 'Karyawan', 'Tanggal', 'Koleksi', 'Record ID', 'Aksi', 'Payload JSON']);
      const lastRow = opsSheet.getLastRow();
      const knownOps = lastRow > 1
        ? new Set(opsSheet.getRange(2, 1, lastRow - 1, 1).getValues().flat().map(String))
        : new Set();
      const operationsToLog = [];

      changes.forEach(change => {
        const collection = String(change.collection || '');
        const action = String(change.action || '');
        const date = String(change.date || '');
        const recordId = String(change.recordId || '');
        const opId = String(change.opId || '');
        if (!['transaksi', 'pengeluaran', 'minuman', 'lapangan', 'minumanMaster'].includes(collection) ||
            !['put', 'delete'].includes(action) || !recordId || !opId || opId.length > 180) {
          throw new Error('Operasi penyimpanan tidak valid.');
        }
        const isCatalog = collection === 'lapangan' || collection === 'minumanMaster';
        if ((!isCatalog && !/^\d{4}-\d{2}-\d{2}$/.test(date)) || (isCatalog && date)) {
          throw new Error('Tanggal data tidak valid.');
        }
        if (knownOps.has(opId)) return;

        const payload = action === 'put' ? JSON.stringify(Object.assign({}, change.record || {}, { id: recordId })) : '';
        if (payload.length > 45000) throw new Error('Data transaksi terlalu besar.');
        operationsToLog.push([opId, new Date(), actor.nama, date, collection, recordId, action, payload]);
        knownOps.add(opId);
      });

      if (operationsToLog.length) {
        opsSheet.getRange(opsSheet.getLastRow() + 1, 1, operationsToLog.length, 8).setValues(operationsToLog);
      }
    } finally {
      lock.releaseLock();
    }
  }

  function migrationChanges_(legacy) {
    const changes = [];
    const collections = ['transaksi', 'pengeluaran', 'minuman'];
    const data = legacy && legacy.data && typeof legacy.data === 'object' ? legacy.data : {};
    Object.keys(data).forEach(date => {
      collections.forEach(collection => {
        const records = Array.isArray(data[date] && data[date][collection]) ? data[date][collection] : [];
        records.forEach((record, index) => {
          if (!record || typeof record !== 'object') return;
          const id = String(record.id || 'legacy-' + date + '-' + collection + '-' + index);
          record.id = id;
          changes.push({ opId: 'legacy:' + date + ':' + collection + ':' + id, date: date, collection: collection, recordId: id, action: 'put', record: record });
        });
      });
    });
    [['lapangan', legacy && legacy.lapangan], ['minumanMaster', legacy && legacy.minuman]].forEach(([collection, records]) => {
      (Array.isArray(records) ? records : []).forEach((record, index) => {
        if (!record || typeof record !== 'object') return;
        const id = String(record.id || 'legacy-' + collection + '-' + index);
        record.id = id;
        changes.push({ opId: 'legacy:' + collection + ':' + id, date: '', collection: collection, recordId: id, action: 'put', record: record });
      });
    });
    return changes;
  }

  function appendSummary_(payload, actor) {
    const spreadsheetTarget = payload.spreadsheetId || payload.spreadsheetUrl || '';
    const sheet = getOrCreateSheet_(spreadsheetTarget);
    const now = new Date();
    const totalPemasukan = Number(payload.totalPemasukan || 0);
    const totalPengeluaran = Number(payload.totalPengeluaran || 0);
    sheet.appendRow([
      payload.tanggal || '', Number(payload.futsalDepanCount || 0), Number(payload.futsalBelakangCount || 0),
      Number(payload.badmintonCount || 0), Number(payload.totalBooking || 0), Number(payload.totalGor || 0),
      Number(payload.totalMinuman || 0), totalPemasukan, totalPengeluaran, Number(payload.labaBersih || 0),
      actor.nama + ' (' + actor.username + ')', now
    ]);
    return { spreadsheetId: sheet.getParent().getId() };
  }

  function doOptions(e) {
    return ContentService.createTextOutput('').setMimeType(ContentService.MimeType.TEXT);
  }

  function doPost(e) {
    try {
      const rawBody = e && e.postData && e.postData.contents ? e.postData.contents : '{}';
      if (rawBody.length > 500000) throw new Error('Ukuran request terlalu besar.');
      const payload = JSON.parse(rawBody || '{}');
      if (!payload || typeof payload !== 'object') throw new Error('Request tidak valid.');
      const action = String(payload.action || 'summary');
      if (action === 'login') {
        return jsonResponse_({ status: 'ok', result: loginEmployee_(payload.username, payload.password) });
      }
      const actor = verifyToken_(payload.token);
      if (action === 'load') return jsonResponse_({ status: 'ok', state: readCloudState_(String(payload.date || '')), serverTime: new Date().toISOString() });
      if (action === 'mutate') {
        commitCloudChanges_(payload.changes, actor, false);
        return jsonResponse_({ status: 'ok', acknowledged: true, serverTime: new Date().toISOString() });
      }
      if (action === 'migrate') {
        const changes = migrationChanges_(payload.legacy || {});
        for (let i = 0; i < changes.length; i += 200) {
          commitCloudChanges_(changes.slice(i, i + 200), actor, true);
        }
        return jsonResponse_({ status: 'ok', imported: changes.length });
      }
      if (action === 'summary') {
        const result = appendSummary_(payload, actor);
        return jsonResponse_({ status: 'ok', spreadsheetId: result.spreadsheetId });
      }
      throw new Error('Aksi tidak dikenali.');
    } catch (err) {
      return jsonResponse_({ status: 'error', message: err.message || 'Terjadi kesalahan server.' });
    }
  }

  function doGet(e) {
    return jsonResponse_({ status: 'ok', message: 'Kasir cloud API aktif. Gunakan POST untuk login dan sinkronisasi.' });
  }
