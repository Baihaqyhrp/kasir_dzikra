  /* ======================================================
    APPS SCRIPT - KASIR DZIKRA SPORT CENTER
    Semua data (rekap, booking GOR, minuman, pengeluaran)
    disimpan dalam SATU SHEET bernama "Data Kasir".
    ------------------------------------------------------
    CARA PASANG:
    1. Buka Google Sheet baru (atau yang sudah ada).
    2. Menu Extensions -> Apps Script.
    3. Hapus semua kode default, ganti dengan isi file ini.
    4. Klik Deploy -> New deployment.
        - Type: Web app
        - Execute as: Me
        - Who has access: Anyone
    5. Klik Deploy, izinkan akses (Authorize access).
    6. Copy URL Web App yang muncul (diakhiri /exec).
    7. Tempel URL itu ke app kasir, tab Pengaturan ->
        Pengaturan Google Sheets -> Simpan.
    ====================================================== */

  const SHEET_NAME = 'Data Kasir';
  const SCRIPT_PROP_SPREADSHEET_ID = 'KASIR_TARGET_SPREADSHEET_ID';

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

  function doOptions(e) {
    return ContentService.createTextOutput('').setMimeType(ContentService.MimeType.TEXT);
  }

  function doPost(e) {
    try {
      const rawBody = e && e.postData && e.postData.contents ? e.postData.getDataAsString() : '{}';
      let payload = {};
      try {
        payload = JSON.parse(rawBody);
      } catch (_) {
        try {
          payload = JSON.parse(decodeURIComponent(rawBody));
        } catch (__) {
          payload = {};
        }
      }
      if (!payload || typeof payload !== 'object') payload = {};

      const spreadsheetTarget = payload.spreadsheetId || payload.spreadsheetUrl || '';
      const sheet = getOrCreateSheet_(spreadsheetTarget);
      const tanggal = payload.tanggal || '';
      const now = new Date();

      const totalPemasukan = Number(payload.totalPemasukan || 0);
      const totalPengeluaran = Number(payload.totalPengeluaran || 0);
      const rowValues = [
        tanggal,
        Number(payload.futsalDepanCount || 0),
        Number(payload.futsalBelakangCount || 0),
        Number(payload.badmintonCount || 0),
        Number(payload.totalBooking || 0),
        Number(payload.totalGor || 0),
        Number(payload.totalMinuman || 0),
        totalPemasukan,
        totalPengeluaran,
        Number(payload.labaBersih || 0),
        String(payload.adminUpload || '-'),
        now
      ];
      sheet.appendRow(rowValues);

      const spreadsheetId = sheet.getParent().getId();
      return setCorsHeaders_(ContentService.createTextOutput(
        JSON.stringify({ status: 'ok', spreadsheetId: spreadsheetId })
      )).setMimeType(ContentService.MimeType.JSON);

    } catch (err) {
      return setCorsHeaders_(ContentService.createTextOutput(
        JSON.stringify({ status: 'error', message: err.message })
      )).setMimeType(ContentService.MimeType.JSON);
    }
  }

  function doGet(e) {
    return setCorsHeaders_(ContentService.createTextOutput(
      JSON.stringify({ status: 'ok', message: 'Web App aktif. Gunakan POST untuk kirim data.' })
    )).setMimeType(ContentService.MimeType.JSON);
  }
