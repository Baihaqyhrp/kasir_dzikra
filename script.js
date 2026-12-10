/* ======================================================
  KASIR DZIKRA SPORT CENTER
  Data bisnis utama disimpan di Google Sheets melalui
  Apps Script. Cache aktif hanya berada di memori.
  localStorage data lama dibaca satu kali saat migrasi.
  ====================================================== */

const LS_LAPANGAN = 'kasir_lapangan';
const LS_MINUMAN = 'kasir_minuman';
const LS_DATA = 'kasir_data';
const LS_SHEET_URL = 'kasir_sheet_url';
const LS_SPREADSHEET_TARGET = 'kasir_spreadsheet_target';
const DEFAULT_SHEET_URL = 'https://script.google.com/macros/s/AKfycbzBY_CbkGn5nQi1iT8UCa9nOkb2aIAUF628M4Z9ElT5eD73Vlj8xPSmSYg33BoA5aaT/exec';
const PREVIOUS_DEFAULT_SHEET_URL = 'https://script.google.com/macros/s/AKfycbwgITofdr0DL_ClGqlpOYsrK4LdSK-wdv5d1P1dhlwhPZziELGFNYSjfY5YWMmqClT4/exec';
const HARGA_LINQ_PER_KOTAK = 21000;
const DP_PER_JAM = 10000;
const CLOUD_TOKEN_KEY = 'kasir_cloud_session';

const JAM_BUKA = 8;   // 08:00
const JAM_TUTUP = 24; // slot terakhir mulai jam 24:00 (tengah malam, selesai 01:00)

const fmtRupiah = (n) => 'Rp ' + Number(n || 0).toLocaleString('id-ID');
const pad2 = (n) => String(n).padStart(2, '0');
const todayStr = () => {
  const d = new Date();
  const off = d.getTimezoneOffset() * 60000;
  return new Date(d - off).toISOString().slice(0, 10);
};
const jamSekarang = () => new Date().toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' });
const uid = () => globalThis.crypto && crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;

function addDays(dateStr, n) {
  const d = new Date(dateStr + 'T00:00:00');
  d.setDate(d.getDate() + n);
  return d.toISOString().slice(0, 10);
}
function jamToMenit(jamStr) {
  const [h, m] = jamStr.split(':').map(Number);
  return h * 60 + m;
}
function fmtDurasi(jam) {
  return (Number.isInteger(jam) ? jam : jam.toFixed(1).replace(/\.0$/, '')) + ' jam';
}

/* ---------------- STORAGE HELPERS ---------------- */
let cloudToken = '';
let currentUser = null;
let cloudState = { lapangan: [], minuman: [], data: {} };
let cloudBaseline = { lapangan: [], minuman: [], data: {} };
let pendingCloudOps = new Map();
let cloudWriteQueue = Promise.resolve();
let cloudReady = false;

function cloneData(value) {
  return JSON.parse(JSON.stringify(value));
}

function emptyDayData() {
  return { transaksi: [], pengeluaran: [], minuman: [] };
}

function apiUrl() {
  return getSheetUrl();
}

async function cloudRequest(action, data = {}, publicRequest = false) {
  const body = Object.assign({ action }, data);
  if (!publicRequest) body.token = cloudToken;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 12000);
  let response;
  try {
    response = await fetch(apiUrl(), {
      method: 'POST',
      mode: 'cors',
      headers: { 'Content-Type': 'text/plain;charset=UTF-8', 'Accept': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal
    });
  } catch (error) {
    if (error.name === 'AbortError') throw new Error('Server tidak merespons dalam 12 detik. Coba lagi.');
    throw error;
  } finally {
    clearTimeout(timeoutId);
  }
  const text = await response.text();
  let result;
  try { result = text ? JSON.parse(text) : {}; } catch (_) { throw new Error('Respons server tidak valid. Periksa URL dan deployment Apps Script.'); }
  if (!response.ok || result.status !== 'ok') throw new Error(result.message || 'Sinkronisasi cloud gagal.');
  return result;
}

function operationId(collection, date, action, id) {
  return [collection, date || 'master', action, id].join(':');
}

function applyCloudOperation(state, operation) {
  const isCatalog = operation.collection === 'lapangan' || operation.collection === 'minumanMaster';
  let records;
  if (isCatalog) {
    const key = operation.collection === 'lapangan' ? 'lapangan' : 'minuman';
    records = state[key];
  } else {
    if (!state.data[operation.date]) state.data[operation.date] = emptyDayData();
    records = state.data[operation.date][operation.collection];
  }
  const index = records.findIndex(record => String(record.id) === String(operation.recordId));
  if (operation.action === 'delete') {
    if (index >= 0) records.splice(index, 1);
  } else {
    if (index >= 0) records.splice(index, 1);
    records.push(operation.record);
  }
}

function applyCloudResponse(result, date) {
  cloudBaseline.lapangan = cloneData(result.lapangan || []);
  cloudBaseline.minuman = cloneData(result.minuman || []);
  cloudState.lapangan = cloneData(result.lapangan || []);
  cloudState.minuman = cloneData(result.minuman || []);
  if (date) {
    const day = result.data && result.data[date] ? result.data[date] : emptyDayData();
    cloudBaseline.data[date] = cloneData(day);
    cloudState.data[date] = cloneData(day);
  }
  pendingCloudOps.forEach(operation => applyCloudOperation(cloudState, operation));
}

function enqueueCloudChanges(changes, date) {
  changes.forEach(operation => pendingCloudOps.set(operation.opId, operation));
  if (!Array.from(pendingCloudOps.values()).some(operation => (operation.date || '') === (date || ''))) return Promise.resolve();

  const task = cloudWriteQueue.then(async () => {
    let batch;
    while ((batch = Array.from(pendingCloudOps.values()).filter(operation => (operation.date || '') === (date || '')).slice(0, 200)).length) {
      await cloudRequest('mutate', { date: date || '', changes: batch });
      batch.forEach(operation => pendingCloudOps.delete(operation.opId));
    }
  });
  cloudWriteQueue = task.catch(() => {});
  return task;
}

function diffCatalog(collection, previous, next) {
  const previousById = new Map(previous.map(record => [String(record.id), record]));
  const nextById = new Map(next.map(record => [String(record.id), record]));
  const changes = [];
  nextById.forEach((record, id) => {
    if (!previousById.has(id)) {
      changes.push({ opId: operationId(collection, '', 'put', id), collection, date: '', recordId: id, action: 'put', record });
    }
  });
  previousById.forEach((record, id) => {
    if (!nextById.has(id)) {
      changes.push({ opId: operationId(collection, '', 'delete', id), collection, date: '', recordId: id, action: 'delete' });
    }
  });
  return changes;
}

function saveCatalog(kind, list) {
  const collection = kind === 'lapangan' ? 'lapangan' : 'minumanMaster';
  const baseline = cloudBaseline[kind];
  const changes = diffCatalog(collection, baseline, list);
  if (!changes.length) return Promise.resolve();
  cloudState[kind] = cloneData(list);
  cloudBaseline[kind] = cloneData(list);
  enqueueCloudChanges(changes, '').catch(error => {
    updateSyncStatus('error', 'Perubahan akan dicoba sinkron ke Google Sheet');
  });
  updateSyncStatus('saving', 'Mengirim perubahan ke Google Sheet');
  setTimeout(() => updateSyncStatus('', 'Perubahan disiapkan sinkron Google Sheet'), 500);
  return Promise.resolve();
}

function deleteCatalogRecord(kind, recordId) {
  const collection = kind === 'lapangan' ? 'lapangan' : 'minumanMaster';
  const stateKey = kind === 'lapangan' ? 'lapangan' : 'minuman';
  const previousList = cloneData(cloudState[stateKey]);
  const updatedList = previousList.filter(record => record.id !== recordId);
  if (updatedList.length === previousList.length) return Promise.resolve(false);

  cloudState[stateKey] = cloneData(updatedList);
  const opId = operationId(collection, '', 'delete', recordId);
  pendingCloudOps.set(opId, {
    opId,
    collection,
    date: '',
    recordId,
    action: 'delete'
  });
  cloudBaseline[stateKey] = cloneData(updatedList);

  enqueueCloudChanges([], '').catch(error => {
    updateSyncStatus('error', 'Penghapusan belum masuk Google Sheet');
  });
  updateSyncStatus('saving', 'Menghapus dari Google Sheet');
  setTimeout(() => updateSyncStatus('', 'Penghapusan dikirim ke Google Sheet'), 500);
  return Promise.resolve(true);
}

function getLapangan() {
  return cloudState.lapangan;
}
function saveLapangan(list) {
  return saveCatalog('lapangan', list);
}

function getMinuman() {
  return cloudState.minuman;
}
function saveMinuman(list) {
  return saveCatalog('minuman', list);
}

function getAllData() {
  return cloudState.data;
}
function saveAllData(data) {
  cloudState.data = data;
}
function getDayData(tanggal) {
  const all = getAllData();
  if (!all[tanggal]) all[tanggal] = emptyDayData();
  if (!all[tanggal].minuman) all[tanggal].minuman = [];
  if (!all[tanggal].transaksi) all[tanggal].transaksi = [];
  if (!all[tanggal].pengeluaran) all[tanggal].pengeluaran = [];
  return all[tanggal];
}
function saveDayData(tanggal, dayObj) {
  const baseline = cloudBaseline.data[tanggal] || emptyDayData();
  const changes = [];
  ['transaksi', 'pengeluaran', 'minuman'].forEach(collection => {
    const previousIds = new Set((baseline[collection] || []).map(record => String(record.id)));
    const nextIds = new Set((dayObj[collection] || []).map(record => String(record.id)));
    const previousById = new Map((baseline[collection] || []).map(record => [String(record.id), record]));
    (dayObj[collection] || []).forEach(record => {
      const recordId = String(record.id);
      const previous = previousById.get(recordId);
      if (!previous || JSON.stringify(previous) !== JSON.stringify(record)) {
        const baseOpId = operationId(collection, tanggal, 'put', record.id);
        const opId = previous ? `${baseOpId}:${Date.now().toString(36)}` : baseOpId;
        changes.push({ opId, date: tanggal, collection, recordId, action: 'put', record });
      }
    });
    (baseline[collection] || []).forEach(record => {
      if (!nextIds.has(String(record.id))) {
        changes.push({ opId: operationId(collection, tanggal, 'delete', record.id), date: tanggal, collection, recordId: String(record.id), action: 'delete' });
      }
    });
  });
  if (!changes.length) return Promise.resolve();
  cloudState.data[tanggal] = cloneData(dayObj);
  cloudBaseline.data[tanggal] = cloneData(dayObj);
  enqueueCloudChanges(changes, tanggal).catch(error => {
    updateSyncStatus('error', 'Perubahan akan dicoba sinkron ke Google Sheet');
  });
  updateSyncStatus('saving', 'Mengirim perubahan ke Google Sheet');
  setTimeout(() => updateSyncStatus('', 'Perubahan disiapkan sinkron Google Sheet'), 500);
  return Promise.resolve();
}

function getSheetUrl() {
  const savedUrl = localStorage.getItem(LS_SHEET_URL);
  return !savedUrl || savedUrl === PREVIOUS_DEFAULT_SHEET_URL ? DEFAULT_SHEET_URL : savedUrl;
}
function saveSheetUrl(url) { localStorage.setItem(LS_SHEET_URL, (url || '').trim() || DEFAULT_SHEET_URL); }
function getSpreadsheetTarget() { return localStorage.getItem(LS_SPREADSHEET_TARGET) || ''; }
function saveSpreadsheetTarget(raw) {
  const value = normalizeSpreadsheetTarget(raw);
  localStorage.setItem(LS_SPREADSHEET_TARGET, value || '');
}

/* ---------------- STATE ---------------- */
let tanggalAktif = todayStr();
let selectedLiveLapanganId = null;

/* ---------------- TOAST ---------------- */
function toast(msg, isError = false) {
  const root = document.getElementById('toast-root');
  const el = document.createElement('div');
  el.className = 'toast' + (isError ? ' toast--error' : '');
  el.textContent = msg;
  root.appendChild(el);
  setTimeout(() => el.remove(), 2400);
}

async function updateSyncStatus(state, message) {
  let status = document.getElementById('sync-status');
  if (!status) {
    status = document.createElement('span');
    status.id = 'sync-status';
    status.className = 'sync-status';
    const header = document.querySelector('.topbar__date');
    if (header) header.parentNode.insertBefore(status, header.nextSibling);
  }
  status.className = 'sync-status' + (state ? ' is-' + state : '');
  status.innerHTML = state === 'saving'
    ? '<i class="fa-solid fa-spinner fa-spin"></i> Menyimpan cloud'
    : state === 'error'
      ? '<i class="fa-solid fa-triangle-exclamation"></i> Belum tersimpan'
      : '<i class="fa-solid fa-cloud-check"></i> Cloud tersimpan';
  status.title = message || status.textContent;
}

async function withButtonFeedback(button, save) {
  if (!button) return save();
  const originalHtml = button.innerHTML;
  const wasDisabled = button.disabled;
  const restore = delay => setTimeout(() => {
    if (!button.isConnected) return;
    button.innerHTML = originalHtml;
    button.disabled = wasDisabled;
    button.classList.remove('is-saving', 'is-saved', 'is-save-error');
  }, delay);

  button.disabled = true;
  updateSyncStatus('saving', 'Mengirim perubahan ke database cloud');
  button.classList.remove('is-saved', 'is-save-error');
  button.classList.add('is-saving');
  button.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Menyimpan...';
  try {
    const result = await save();
    button.classList.remove('is-saving');
    button.classList.add('is-saved');
    button.innerHTML = '<i class="fa-solid fa-check"></i> Tersimpan';
    updateSyncStatus('', 'Perubahan tersimpan dan dikirim ke Google Sheet');
    restore(850);
    return result;
  } catch (error) {
    button.classList.remove('is-saving');
    button.classList.add('is-save-error');
    button.innerHTML = '<i class="fa-solid fa-triangle-exclamation"></i> Gagal menyimpan';
    updateSyncStatus('error', 'Perubahan belum masuk antrean Google Sheet');
    restore(1800);
    throw error;
  }
}

/* ---------------- TABS ---------------- */
function initTabs() {
  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => goToTab(btn.dataset.tab));
  });
}
function goToTab(tab) {
  document.querySelectorAll('.tab-btn').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
  document.querySelectorAll('.tab-panel').forEach(p => p.classList.toggle('active', p.id === 'tab-' + tab));
  if (tab === 'rekap') renderRekap();
  if (tab === 'live') renderLiveBooking();
  if (tab === 'minuman') renderPenjualanMinuman();
  const fab = document.getElementById('fab-live');
  if (fab) fab.classList.toggle('hide', tab === 'live');
}

/* ---------------- TANGGAL AKTIF ---------------- */
function initTanggal() {
  const input = document.getElementById('tanggal-aktif');
  input.value = tanggalAktif;
  input.addEventListener('change', async () => {
    const tanggalBaru = input.value || todayStr();
    try {
      await loadCloudDay(tanggalBaru);
    } catch (error) {
      input.value = tanggalAktif;
      toast('Data tanggal tersebut gagal dimuat dari cloud', true);
      return;
    }
    tanggalAktif = tanggalBaru;
    renderAllForTanggal();
  });
}
function renderAllForTanggal() {
  renderLiveBooking();
  renderTransaksi();
  renderPenjualanMinuman();
  renderPengeluaran();
  renderRekap();
  refreshJamMulaiOptions();
  validateSlotPreview();
}

/* ---------------- LAPANGAN (dropdown & pengaturan) ---------------- */
function renderDropdownLapangan() {
  const sel = document.getElementById('input-lapangan');
  const list = getLapangan();
  const prev = sel.value;
  sel.innerHTML = list.map(l => `<option value="${escapeHtml(l.id)}">${escapeHtml(l.nama)}</option>`).join('');
  if (list.some(l => l.id === prev)) sel.value = prev;
  const found = list.find(l => l.id === sel.value) || list[0];
  if (found) document.getElementById('input-harga-jam').value = found.harga;
  sel.onchange = () => {
    const f = list.find(l => l.id === sel.value);
    if (f) document.getElementById('input-harga-jam').value = f.harga;
    updatePreviewTotal();
    validateSlotPreview();
  };
}

function resetFormLapangan() {
  const form = document.getElementById('form-lapangan');
  form.reset();
  document.getElementById('edit-lapangan-id').value = '';
  form.querySelector('[type="submit"]').innerHTML = '<i class="fa-solid fa-plus"></i> <span>Tambah Lapangan</span>';
  document.getElementById('btn-batal-edit-lapangan').classList.remove('visible');
}

function renderTabelLapangan() {
  const list = getLapangan();
  const tbody = document.querySelector('#tabel-lapangan tbody');
  tbody.innerHTML = list.map(l => `
    <tr>
      <td><strong>${escapeHtml(l.nama)}</strong></td>
      <td>${fmtRupiah(l.harga)}</td>
      <td>
        <div class="settings-row-actions">
          <button type="button" class="btn-edit" data-id="${escapeHtml(l.id)}" title="Edit lapangan"><i class="fa-solid fa-pencil"></i></button>
          <button type="button" class="btn-del" data-id="${escapeHtml(l.id)}" title="Hapus lapangan"><i class="fa-solid fa-trash"></i></button>
        </div>
      </td>
    </tr>
  `).join('');
  tbody.querySelectorAll('.btn-edit').forEach(btn => {
    btn.addEventListener('click', () => {
      const lapangan = getLapangan().find(l => l.id === btn.dataset.id);
      if (!lapangan) return;
      document.getElementById('edit-lapangan-id').value = lapangan.id;
      document.getElementById('input-nama-lapangan').value = lapangan.nama;
      document.getElementById('input-harga-default').value = lapangan.harga;
      document.querySelector('#form-lapangan [type="submit"]').innerHTML = '<i class="fa-solid fa-floppy-disk"></i> <span>Simpan Perubahan</span>';
      document.getElementById('btn-batal-edit-lapangan').classList.add('visible');
      document.getElementById('input-nama-lapangan').focus();
    });
  });
  tbody.querySelectorAll('.btn-del').forEach(btn => {
    btn.addEventListener('click', async () => {
      const lapangan = getLapangan().find(l => l.id === btn.dataset.id);
      if (!lapangan || !window.confirm(`Hapus lapangan "${lapangan.nama}" dari daftar?`)) return;
      const updated = getLapangan().filter(l => l.id !== btn.dataset.id);
      try { await saveLapangan(updated); } catch (error) { toast('Lapangan gagal dihapus dari cloud', true); return; }
      resetFormLapangan();
      renderTabelLapangan();
      renderDropdownLapangan();
      renderLiveBooking();
      toast('Lapangan dihapus');
    });
  });
}

function initFormLapangan() {
  document.getElementById('btn-batal-edit-lapangan').addEventListener('click', resetFormLapangan);
  document.getElementById('form-lapangan').addEventListener('submit', async (e) => {
    e.preventDefault();
    const nama = document.getElementById('input-nama-lapangan').value.trim();
    const harga = Number(document.getElementById('input-harga-default').value);
    if (!nama || harga < 0) return;
    const editId = document.getElementById('edit-lapangan-id').value;
    const list = getLapangan();
    if (editId) {
      const lapangan = list.find(l => l.id === editId);
      if (lapangan) Object.assign(lapangan, { nama, harga });
    } else {
      list.push({ id: uid(), nama, harga });
    }
    const button = e.currentTarget.querySelector('[type="submit"]');
    try { await withButtonFeedback(button, () => saveLapangan(list)); } catch (error) { toast('Lapangan gagal disimpan ke cloud', true); return; }
    resetFormLapangan();
    renderTabelLapangan();
    renderDropdownLapangan();
    renderLiveBooking();
    toast(editId ? 'Lapangan diperbarui' : 'Lapangan ditambahkan');
  });
}

/* ---------------- MINUMAN (dropdown & pengaturan) ---------------- */
function renderDropdownMinuman() {
  const sel = document.getElementById('input-jenis-minuman');
  const list = getMinuman();
  const prev = sel.value;
  sel.innerHTML = list.map(m => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.nama)}</option>`).join('');
  if (list.some(m => m.id === prev)) sel.value = prev;
  sel.onchange = () => {
    syncMinumanFormMode();
  };
  syncMinumanFormMode();
}

function resetFormMinumanSetting() {
  const form = document.getElementById('form-minuman-setting');
  form.reset();
  document.getElementById('edit-minuman-id').value = '';
  document.getElementById('preview-harga-minuman-setting').textContent = 'Ketik angka untuk melihat konversi →';
  form.querySelector('[type="submit"]').innerHTML = '<i class="fa-solid fa-plus"></i> <span>Tambah Minuman</span>';
  document.getElementById('btn-batal-edit-minuman').classList.remove('visible');
}

function renderTabelMinumanSetting() {
  const list = getMinuman();
  const tbody = document.querySelector('#tabel-minuman-setting tbody');
  tbody.innerHTML = list.map(m => `
    <tr>
      <td><strong>${escapeHtml(m.nama)}</strong></td>
      <td>${fmtRupiah(m.harga)}</td>
      <td>
        <div class="settings-row-actions">
          <button type="button" class="btn-edit" data-id="${escapeHtml(m.id)}" title="Edit minuman"><i class="fa-solid fa-pencil"></i></button>
          <button type="button" class="btn-del" data-id="${escapeHtml(m.id)}" title="Hapus minuman"><i class="fa-solid fa-trash"></i></button>
        </div>
      </td>
    </tr>
  `).join('');
  tbody.querySelectorAll('.btn-edit').forEach(btn => {
    btn.addEventListener('click', () => {
      const minuman = getMinuman().find(m => m.id === btn.dataset.id);
      if (!minuman) return;
      document.getElementById('edit-minuman-id').value = minuman.id;
      document.getElementById('input-nama-minuman').value = minuman.nama;
      document.getElementById('input-harga-minuman-setting').value = Math.round(minuman.harga / 1000);
      document.getElementById('preview-harga-minuman-setting').textContent = '= ' + fmtRupiah(minuman.harga);
      document.querySelector('#form-minuman-setting [type="submit"]').innerHTML = '<i class="fa-solid fa-floppy-disk"></i> <span>Simpan Perubahan</span>';
      document.getElementById('btn-batal-edit-minuman').classList.add('visible');
      document.getElementById('input-nama-minuman').focus();
    });
  });
  tbody.querySelectorAll('.btn-del').forEach(btn => {
    btn.addEventListener('click', async () => {
      const target = list.find(m => m.id === btn.dataset.id);
      if (!target || !window.confirm(`Hapus minuman "${target.nama}" dari daftar?`)) return;

      const deleted = await deleteCatalogRecord('minuman', btn.dataset.id);
      if (!deleted) {
        toast('Minuman sudah tidak ada di daftar', true);
        return;
      }
      resetFormMinumanSetting();
      renderTabelMinumanSetting();
      renderDropdownMinuman();
      toast('Minuman dihapus dari daftar');
    });
  });
}

function initFormMinumanSetting() {
  const ribuanInput = document.getElementById('input-harga-minuman-setting');
  const previewEl = document.getElementById('preview-harga-minuman-setting');
  ribuanInput.addEventListener('input', () => {
    const v = Number(ribuanInput.value) || 0;
    previewEl.textContent = v > 0 ? '= ' + fmtRupiah(v * 1000) : 'Ketik angka untuk melihat konversi →';
  });

  document.getElementById('btn-batal-edit-minuman').addEventListener('click', resetFormMinumanSetting);
  document.getElementById('form-minuman-setting').addEventListener('submit', async (e) => {
    e.preventDefault();
    const nama = document.getElementById('input-nama-minuman').value.trim();
    const ribuan = Number(ribuanInput.value);
    if (!nama || ribuan < 0) {
      toast('Isi nama dan harga dengan benar', true);
      return;
    }
    const harga = ribuan * 1000;
    const editId = document.getElementById('edit-minuman-id').value;
    const list = getMinuman();
    if (editId) {
      const minuman = list.find(m => m.id === editId);
      if (minuman) Object.assign(minuman, { nama, harga });
    } else {
      if (!ribuan) {
        toast('Isi nama dan harga dengan benar', true);
        return;
      }
      list.push({ id: uid(), nama, harga });
    }
    const button = e.currentTarget.querySelector('[type="submit"]');
    try { await withButtonFeedback(button, () => saveMinuman(list)); } catch (error) { toast('Minuman gagal disimpan ke cloud', true); return; }
    resetFormMinumanSetting();
    renderTabelMinumanSetting();
    renderDropdownMinuman();
    toast(editId ? 'Minuman diperbarui' : 'Minuman ditambahkan');
  });
}

/* ---------------- JAM MULAI OPTIONS ---------------- */
function refreshJamMulaiOptions() {
  const sel = document.getElementById('input-mulai');
  const prev = sel.value;
  let opts = '';
  for (let h = JAM_BUKA; h <= JAM_TUTUP; h++) {
    const val = pad2(h) + ':00';
    opts += `<option value="${val}">${val}</option>`;
  }
  sel.innerHTML = opts;
  if ([...sel.options].some(o => o.value === prev)) sel.value = prev;
}

/* ---------------- FORM TRANSAKSI (GOR) ---------------- */
function updatePreviewTotal() {
  const jam = Number(document.getElementById('input-jam').value) || 0;
  const harga = Number(document.getElementById('input-harga-jam').value) || 0;
  const total = jam * harga;
  const mode = document.getElementById('input-cara-bayar').value;
  const dibayar = mode === 'dp' ? Math.min(total, jam * DP_PER_JAM) : mode === 'lunas' ? total : 0;
  document.getElementById('preview-total').textContent = `${fmtRupiah(total)} · ${fmtRupiah(dibayar)} · ${fmtRupiah(total - dibayar)}`;
}

function setModePembayaran(mode) {
  document.getElementById('input-cara-bayar').value = mode;
  document.querySelectorAll('#payment-mode-toggle .pay-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.caraBayar === mode);
  });
  updatePreviewTotal();
}

function cekBentrok(lapanganId, mulaiMenit, selesaiMenit, excludeId = null) {
  const day = getDayData(tanggalAktif);
  return day.transaksi.some(t => {
    if (t.lapanganId !== lapanganId) return false;
    if (excludeId && t.id === excludeId) return false;
    const tMulai = jamToMenit(t.mulai);
    const tSelesai = tMulai + t.durasi * 60;
    return mulaiMenit < tSelesai && tMulai < selesaiMenit;
  });
}

function validateSlotPreview() {
  const sel = document.getElementById('input-lapangan');
  const lapanganId = sel.value;
  const mulai = document.getElementById('input-mulai').value;
  const jam = Number(document.getElementById('input-jam').value) || 0;
  const warningEl = document.getElementById('form-warning');
  const submitBtn = document.querySelector('#form-transaksi .btn-submit');
  if (!lapanganId || !mulai || !jam) { warningEl.textContent = ''; submitBtn.disabled = false; return true; }

  const mulaiMenit = jamToMenit(mulai);
  const selesaiMenit = mulaiMenit + jam * 60;
  const bentrok = cekBentrok(lapanganId, mulaiMenit, selesaiMenit);

  if (bentrok) {
    warningEl.textContent = '⚠ Slot ini sudah dibooking, pilih jam lain atau lapangan lain.';
    warningEl.classList.remove('ok');
    submitBtn.disabled = true;
    return false;
  } else {
    warningEl.textContent = '';
    submitBtn.disabled = false;
    return true;
  }
}

function hitungJamSelesai(mulai, jam) {
  const mulaiMenit = jamToMenit(mulai);
  const totalMenit = mulaiMenit + jam * 60;
  const selesaiJam = Math.floor(totalMenit / 60) % 24;
  const selesaiMenit = Math.round(totalMenit % 60);
  return pad2(selesaiJam) + ':' + pad2(selesaiMenit);
}

function initFormTransaksi() {
  document.getElementById('input-jam').addEventListener('input', () => {
    updatePreviewTotal();
    validateSlotPreview();
    syncDurasiChips();
  });
  document.getElementById('input-harga-jam').addEventListener('input', updatePreviewTotal);
  document.getElementById('input-mulai').addEventListener('change', validateSlotPreview);
  document.querySelectorAll('#payment-mode-toggle .pay-btn').forEach(btn => {
    btn.addEventListener('click', () => setModePembayaran(btn.dataset.caraBayar));
  });

  document.querySelectorAll('#durasi-chips .chip').forEach(chip => {
    chip.addEventListener('click', () => {
      document.getElementById('input-jam').value = chip.dataset.val;
      updatePreviewTotal();
      validateSlotPreview();
      syncDurasiChips();
    });
  });

  document.querySelectorAll('.pay-btn[data-metode]').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.pay-btn[data-metode]').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      document.getElementById('input-metode').value = btn.dataset.metode;
    });
  });

  document.querySelectorAll('#kasir-toggle-gor .pay-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#kasir-toggle-gor .pay-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      document.getElementById('input-kasir-gor').value = btn.dataset.kasir;
    });
  });

  document.getElementById('form-transaksi').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!validateSlotPreview()) { toast('Slot bentrok dengan booking lain', true); return; }

    const sel = document.getElementById('input-lapangan');
    const lapanganId = sel.value;
    const lapanganNama = sel.options[sel.selectedIndex] ? sel.options[sel.selectedIndex].text : '-';
    const mulai = document.getElementById('input-mulai').value;
    const jam = Number(document.getElementById('input-jam').value);
    const hargaJam = Number(document.getElementById('input-harga-jam').value);
    const nama = document.getElementById('input-nama').value.trim() || '-';
    const caraBayar = document.getElementById('input-cara-bayar').value;
    const metode = document.getElementById('input-metode').value;
    const shift = document.getElementById('input-kasir-gor').value;
    const kasir = `${shift} · ${currentUser.nama}`;
    const total = jam * hargaJam;
    const dp = caraBayar === 'dp' ? Math.min(total, jam * DP_PER_JAM) : total;
    const sisa = total - dp;

    if (!jam || hargaJam < 0 || !mulai) {
      toast('Lengkapi data booking dengan benar', true);
      return;
    }

    const selesai = hitungJamSelesai(mulai, jam);

    const day = getDayData(tanggalAktif);
    day.transaksi.push({
      id: uid(),
      waktuInput: jamSekarang(),
      caraBayar,
      lapanganId,
      lapangan: lapanganNama,
      mulai,
      selesai,
      pelanggan: nama,
      durasi: jam,
      metode,
      kasir,
      petugas: currentUser.nama,
      total,
      dp,
      sisa,
      pelunasan: 0,
      lunas: sisa === 0
    });
    const button = e.currentTarget.querySelector('[type="submit"]');
    try { await withButtonFeedback(button, () => saveDayData(tanggalAktif, day)); } catch (error) { toast('Booking belum tersimpan di cloud. Coba lagi.', true); return; }

    e.target.reset();
    document.querySelectorAll('.pay-btn[data-metode]').forEach(b => b.classList.remove('active'));
    document.querySelector('.pay-btn[data-metode="Cash"]').classList.add('active');
    document.getElementById('input-metode').value = 'Cash';
    setModePembayaran('dp');
    document.getElementById('input-jam').value = 1;
    syncDurasiChips();
    renderDropdownLapangan();
    refreshJamMulaiOptions();
    updatePreviewTotal();
    validateSlotPreview();

    renderTransaksi();
    renderLiveBooking();
    toast('Booking tersimpan');
  });
}

function syncDurasiChips() {
  const val = document.getElementById('input-jam').value;
  document.querySelectorAll('#durasi-chips .chip').forEach(c => {
    c.classList.toggle('active', c.dataset.val === val);
  });
}

async function hapusSemuaRiwayat(collection, label, buttonId, renderCallback) {
  const day = getDayData(tanggalAktif);
  const count = Array.isArray(day[collection]) ? day[collection].length : 0;
  if (!count) {
    toast(`Tidak ada ${label} untuk dihapus`, true);
    return;
  }
  const confirmed = window.confirm(`Hapus semua ${count} ${label} pada tanggal ${tanggalAktif}?`);
  if (!confirmed) return;

  const button = document.getElementById(buttonId);
  if (button) {
    button.disabled = true;
    button.classList.add('is-clearing');
    button.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Menghapus...';
  }

  try {
    const updatedDay = Object.assign({}, day, { [collection]: [] });
    await saveDayData(tanggalAktif, updatedDay);
    cloudState.data[tanggalAktif] = updatedDay;
    cloudBaseline.data[tanggalAktif] = cloneData(updatedDay);
    renderCallback();
    if (collection === 'transaksi') {
      renderLiveBooking();
      validateSlotPreview();
    }
    toast(`Semua ${label} di tanggal ini dihapus`);
  } catch (error) {
    toast(`Gagal menghapus ${label} dari cloud`, true);
  } finally {
    if (button) {
      button.disabled = false;
      button.classList.remove('is-clearing');
      button.innerHTML = '<i class="fa-solid fa-trash-can"></i> Hapus semua';
    }
  }
}

function initHapusSemuaRiwayat() {
  document.getElementById('btn-hapus-semua-booking')?.addEventListener('click', () =>
    hapusSemuaRiwayat('transaksi', 'booking', 'btn-hapus-semua-booking', renderTransaksi));
  document.getElementById('btn-hapus-semua-minuman')?.addEventListener('click', () =>
    hapusSemuaRiwayat('minuman', 'penjualan minuman', 'btn-hapus-semua-minuman', renderPenjualanMinuman));
  document.getElementById('btn-hapus-semua-pengeluaran')?.addEventListener('click', () =>
    hapusSemuaRiwayat('pengeluaran', 'pengeluaran', 'btn-hapus-semua-pengeluaran', renderPengeluaran));
}

function renderTransaksi() {
  const day = getDayData(tanggalAktif);
  const tbody = document.querySelector('#tabel-transaksi tbody');
  const emptyMsg = document.getElementById('empty-transaksi');

  document.getElementById('jumlah-transaksi').textContent = day.transaksi.length + ' booking';

  if (!day.transaksi.length) {
    tbody.innerHTML = '';
    emptyMsg.style.display = 'block';
    return;
  }
  emptyMsg.style.display = 'none';

  tbody.innerHTML = day.transaksi.slice().reverse().map(t => `
    <tr>
      <td>${t.mulai}${t.selesai ? '–' + t.selesai : ''}</td>
      <td>${escapeHtml(t.lapangan)}</td>
      <td>${escapeHtml(t.pelanggan)}</td>
      <td>${fmtDurasi(t.durasi)}</td>
      <td><span class="pill-metode ${escapeHtml(t.metode)}">${escapeHtml(t.metode)}</span></td>
      <td><span class="pill-kasir">${escapeHtml(t.kasir || '-')}</span></td>
      <td>${fmtRupiah(t.total)}</td>
      <td><span class="payment-state ${t.lunas === false ? 'is-pending' : 'is-paid'}">${t.lunas === false ? `${Number(t.dp) > 0 ? `DP ${fmtRupiah(t.dp)} · ` : 'Belum bayar · '}Sisa ${fmtRupiah(t.sisa)}` : 'Lunas'}</span></td>
      <td class="booking-actions">${t.lunas === false ? `<button type="button" class="btn-pay" data-payment-id="${escapeHtml(t.id)}"><i class="fa-solid fa-money-bill-wave"></i> Lunasi</button>` : ''}<button class="btn-del" data-id="${escapeHtml(t.id)}" aria-label="Hapus booking"><i class="fa-solid fa-trash"></i></button></td>
    </tr>
  `).join('');

  tbody.querySelectorAll('.btn-del').forEach(btn => {
    btn.addEventListener('click', async () => {
      const d = getDayData(tanggalAktif);
      d.transaksi = d.transaksi.filter(t => t.id !== btn.dataset.id);
      try { await saveDayData(tanggalAktif, d); } catch (error) { toast('Booking belum bisa dihapus dari cloud', true); return; }
      renderTransaksi();
      renderLiveBooking();
      validateSlotPreview();
      toast('Booking dihapus');
    });
  });

  tbody.querySelectorAll('.btn-pay').forEach(btn => {
    btn.addEventListener('click', () => {
      const booking = getDayData(tanggalAktif).transaksi.find(t => t.id === btn.dataset.paymentId);
      if (booking) showBookingModal(booking);
    });
  });
}

/* ---------------- LIVE BOOKING BOARD ---------------- */
function renderLiveBookingBoard(tableSelector, labelSelector, selectedLapanganId = null, showAllWhenNoSelection = false) {
  const list = getLapangan();
  const day = getDayData(tanggalAktif);
  const table = document.querySelector(tableSelector);
  if (!table) return;
  const thead = table.querySelector('thead tr');
  const tbody = table.querySelector('tbody');

  const tgl = new Date(tanggalAktif + 'T00:00:00');
  if (labelSelector) {
    const label = document.querySelector(labelSelector);
    if (label) {
      label.textContent = tgl.toLocaleDateString('id-ID', { weekday: 'long', day: 'numeric', month: 'short' });
    }
  }

  const visibleList = selectedLapanganId ? list.filter(l => l.id === selectedLapanganId) : list;
  const hasSelection = !!selectedLapanganId;
  if (!hasSelection && !showAllWhenNoSelection) {
    if (thead) thead.innerHTML = '<th>Jam</th><th>Live Booking</th>';
    tbody.innerHTML = `
      <tr>
        <td colspan="2" class="empty-msg">Pilih lapangan di atas untuk melihat jadwal live booking.</td>
      </tr>
    `;
    return;
  }

  let headHtml = '<th>Jam</th>';
  visibleList.forEach(l => headHtml += `<th>${escapeHtml(l.nama)}</th>`);
  if (thead) thead.innerHTML = headHtml;

  tbody.innerHTML = Array.from({ length: JAM_TUTUP - JAM_BUKA + 1 }, (_, index) => {
    const h = JAM_BUKA + index;
    let row = `<td class="jam-cell">${pad2(h)}:00</td>`;
    visibleList.forEach(l => {
      const slotMulai = h * 60;
      const slotSelesai = slotMulai + 60;
      const trx = day.transaksi.find(t => {
        if (t.lapanganId !== l.id) return false;
        const tMulai = jamToMenit(t.mulai);
        const tSelesai = tMulai + t.durasi * 60;
        return slotMulai < tSelesai && tMulai < slotSelesai;
      });
      if (trx) {
        row += `<td><div class="slot booked" data-trx-id="${escapeHtml(trx.id)}" title="Klik untuk lihat detail / batalkan">${escapeHtml(trx.pelanggan)}<small>${escapeHtml(trx.metode)} · ${escapeHtml(trx.kasir || '-')}</small></div></td>`;
      } else {
        row += `<td><button type="button" class="slot free" data-lapangan="${escapeHtml(l.id)}" data-jam="${pad2(h)}:00" aria-label="Booking ${escapeHtml(l.nama)} pukul ${pad2(h)}:00">Kosong<small>Tap untuk booking</small></button></td>`;
      }
    });
    return `<tr>${row}</tr>`;
  }).join('');

  tbody.querySelectorAll('.slot.free').forEach(el => {
    el.addEventListener('click', () => {
      goToTab('transaksi');
      document.getElementById('input-lapangan').value = el.dataset.lapangan;
      document.getElementById('input-lapangan').dispatchEvent(new Event('change'));
      refreshJamMulaiOptions();
      document.getElementById('input-mulai').value = el.dataset.jam;
      validateSlotPreview();
    });
  });

  tbody.querySelectorAll('.slot.booked').forEach(el => {
    el.addEventListener('click', () => {
      const day = getDayData(tanggalAktif);
      const trx = day.transaksi.find(t => t.id === el.dataset.trxId);
      if (trx) showBookingModal(trx);
    });
  });
}

function renderLiveLapanganPicker() {
  const root = document.getElementById('live-lapangan-picker');
  if (!root) return;
  const list = getLapangan();
  if (!list.some(l => l.id === selectedLiveLapanganId)) selectedLiveLapanganId = list.length ? list[0].id : null;
  root.innerHTML = list.map(l => `
    <button type="button" class="lapangan-chip ${l.id === selectedLiveLapanganId ? 'active' : ''}" data-id="${escapeHtml(l.id)}">${escapeHtml(l.nama)}</button>
  `).join('');
  root.querySelectorAll('.lapangan-chip').forEach(btn => {
    btn.addEventListener('click', () => {
      selectedLiveLapanganId = btn.dataset.id;
      renderLiveLapanganPicker();
      renderLiveBooking();
    });
  });
}

function renderLiveBooking() {
  renderLiveLapanganPicker();
  renderLiveBookingBoard('#tabel-live', '#live-tanggal-label', selectedLiveLapanganId, false);
}

function renderLiveBookingRekap() {
  renderLiveBookingBoard('#tabel-live-rekap', null, null, true);
}

/* ---------------- MODAL DETAIL / BATALKAN BOOKING ---------------- */
function closeModal() {
  document.getElementById('modal-root').innerHTML = '';
}

function showBookingModal(trx) {
  const root = document.getElementById('modal-root');
  const dp = typeof trx.dp === 'number' ? trx.dp : trx.total;
  const sisa = trx.lunas === false ? Number(trx.sisa) || 0 : 0;
  root.innerHTML = `
    <div class="modal-overlay" id="modal-overlay">
      <div class="modal-box">
        <h3><i class="fa-solid fa-calendar-check" style="color:var(--c-primary)"></i> Detail Booking</h3>
        <div class="modal-row"><span>Lapangan</span><span>${escapeHtml(trx.lapangan)}</span></div>
        <div class="modal-row"><span>Jam</span><span>${trx.mulai} – ${trx.selesai}</span></div>
        <div class="modal-row"><span>Durasi</span><span>${fmtDurasi(trx.durasi)}</span></div>
        <div class="modal-row"><span>Pelanggan</span><span>${escapeHtml(trx.pelanggan)}</span></div>
        <div class="modal-row"><span>Metode</span><span>${escapeHtml(trx.metode)}</span></div>
        <div class="modal-row"><span>Kasir</span><span>${escapeHtml(trx.kasir || '-')}</span></div>
        <div class="modal-row"><span>Total</span><span>${fmtRupiah(trx.total)}</span></div>
        <div class="modal-row"><span>DP dibayar</span><span>${fmtRupiah(dp)}</span></div>
        <div class="modal-row"><span>Sisa pembayaran</span><span>${fmtRupiah(sisa)}</span></div>
        ${sisa > 0 ? `<label class="settlement-label" for="metode-pelunasan">Metode pelunasan</label>
        <select id="metode-pelunasan" class="settlement-select"><option value="Cash">Cash</option><option value="QRIS">QRIS</option></select>` : '<p class="payment-complete">Pembayaran sudah lunas.</p>'}
        <div class="modal-actions">
          <button class="btn-modal-close" id="btn-modal-close">Tutup</button>
          ${sisa > 0 ? `<button class="btn-modal-pay" id="btn-modal-pay"><i class="fa-solid fa-check"></i> Catat pelunasan ${fmtRupiah(sisa)}</button>` : ''}
          <button class="btn-modal-cancel" id="btn-modal-cancel"><i class="fa-solid fa-ban"></i> Batalkan Booking</button>
        </div>
      </div>
    </div>
  `;
  document.getElementById('btn-modal-close').addEventListener('click', closeModal);
  document.getElementById('modal-overlay').addEventListener('click', (e) => {
    if (e.target.id === 'modal-overlay') closeModal();
  });
  document.getElementById('btn-modal-pay')?.addEventListener('click', async () => {
    const day = getDayData(tanggalAktif);
    const booking = day.transaksi.find(t => t.id === trx.id);
    if (!booking || booking.lunas !== false) return;
    booking.pelunasan = Number(booking.sisa) || 0;
    booking.metodePelunasan = document.getElementById('metode-pelunasan').value;
    booking.sisa = 0;
    booking.lunas = true;
    try { await saveDayData(tanggalAktif, day); } catch (error) { toast('Pelunasan belum tersimpan di cloud', true); return; }
    closeModal();
    renderTransaksi();
    renderLiveBooking();
    toast('Pelunasan berhasil dicatat');
  });
  document.getElementById('btn-modal-cancel').addEventListener('click', async () => {
    const day = getDayData(tanggalAktif);
    day.transaksi = day.transaksi.filter(t => t.id !== trx.id);
    try { await saveDayData(tanggalAktif, day); } catch (error) { toast('Booking belum bisa dibatalkan di cloud', true); return; }
    closeModal();
    renderLiveBooking();
    renderTransaksi();
    validateSlotPreview();
    toast('Booking dibatalkan, slot kembali kosong');
  });
}

/* ---------------- FORM PENJUALAN MINUMAN ---------------- */
function isLinqMinumanName(nama) {
  return String(nama || '').trim().toLowerCase() === 'linq';
}

function updatePreviewTotalMinuman() {
  const sel = document.getElementById('input-jenis-minuman');
  const qtyInput = document.getElementById('input-jumlah-minuman');
  const priceInput = document.getElementById('input-harga-minuman');
  const previewEl = document.getElementById('preview-total-minuman');
  if (!sel || !qtyInput || !priceInput || !previewEl) return;

  const list = getMinuman();
  const m = list.find(x => x.id === sel.value) || list[0];
  if (!m) {
    previewEl.textContent = fmtRupiah(0);
    return;
  }

  const qty = Number(qtyInput.value);
  const hargaSatuan = isLinqMinumanName(m.nama) ? Number(priceInput.value) : Number(m.harga);
  const total = Number.isSafeInteger(qty) && qty > 0 ? hargaSatuan * qty : 0;
  previewEl.textContent = fmtRupiah(Number.isSafeInteger(total) ? total : 0);
}

function syncMinumanFormMode() {
  const sel = document.getElementById('input-jenis-minuman');
  const qtyRow = document.getElementById('row-jumlah-minuman');
  const priceRow = document.getElementById('row-harga-minuman');
  const qtyInput = document.getElementById('input-jumlah-minuman');
  const priceInput = document.getElementById('input-harga-minuman');
  if (!sel || !qtyRow || !priceRow || !qtyInput || !priceInput) return;

  const list = getMinuman();
  const m = list.find(x => x.id === sel.value) || list[0];
  const isLinq = m ? isLinqMinumanName(m.nama) : false;

  qtyRow.style.display = 'flex';
  qtyRow.querySelector('label').textContent = isLinq ? 'Jumlah (kotak)' : 'Jumlah (biji)';
  priceRow.style.display = isLinq ? 'flex' : 'none';
  qtyInput.disabled = false;
  priceInput.disabled = !isLinq;
  priceInput.step = isLinq ? '1' : '500';

  if (!Number.isSafeInteger(Number(qtyInput.value)) || Number(qtyInput.value) < 1) qtyInput.value = 1;
  if (isLinq) {
    if (!Number.isSafeInteger(Number(priceInput.value)) || Number(priceInput.value) < 1) {
      priceInput.value = Number(m.harga) || HARGA_LINQ_PER_KOTAK;
    }
  } else {
    priceInput.value = '';
  }

  updatePreviewTotalMinuman();
}

function initFormMinuman() {
  document.getElementById('input-jumlah-minuman').addEventListener('input', updatePreviewTotalMinuman);
  document.getElementById('input-harga-minuman').addEventListener('input', updatePreviewTotalMinuman);

  document.querySelectorAll('#kasir-toggle-minuman .pay-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#kasir-toggle-minuman .pay-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      document.getElementById('input-kasir-minuman').value = btn.dataset.kasir;
    });
  });

  document.getElementById('form-minuman').addEventListener('submit', async (e) => {
    e.preventDefault();
    const sel = document.getElementById('input-jenis-minuman');
    const minumanId = sel.value;
    const list = getMinuman();
    const m = list.find(x => x.id === minumanId);
    if (!m) { toast('Pilih minuman terlebih dahulu', true); return; }

    const isLinq = isLinqMinumanName(m.nama);
    const jumlah = Number(document.getElementById('input-jumlah-minuman').value);
    const hargaSatuan = isLinq ? Number(document.getElementById('input-harga-minuman').value) : Number(m.harga);
    const shift = document.getElementById('input-kasir-minuman').value;
    const kasir = `${shift} · ${currentUser.nama}`;

    if (!Number.isSafeInteger(jumlah) || jumlah < 1) {
      toast(isLinq ? 'Jumlah kotak harus bilangan bulat minimal 1' : 'Jumlah minuman harus bilangan bulat minimal 1', true);
      return;
    }

    const total = hargaSatuan * jumlah;
    if (!Number.isSafeInteger(hargaSatuan) || hargaSatuan <= 0 || !Number.isSafeInteger(total)) {
      toast('Harga atau total penjualan tidak valid', true);
      return;
    }

    const submitButton = e.currentTarget.querySelector('[type="submit"]');
    try {
      const day = getDayData(tanggalAktif);
      if (!Array.isArray(day.minuman)) day.minuman = [];
      day.minuman.push({
        id: uid(),
        jam: jamSekarang(),
        minumanId,
        nama: m.nama,
        jumlah,
        hargaSatuan,
        kasir,
        petugas: currentUser.nama,
        total
      });
      await withButtonFeedback(submitButton, () => saveDayData(tanggalAktif, day));
    } catch (error) {
      toast('Penjualan gagal disimpan. Periksa penyimpanan perangkat lalu coba lagi.', true);
      return;
    }

    document.getElementById('input-jumlah-minuman').value = 1;
    document.getElementById('input-harga-minuman').value = '';
    syncMinumanFormMode();

    renderPenjualanMinuman();
    toast('Penjualan minuman tersimpan');
  });
}

async function catatMinumanCepat(minumanId, card = null) {
  if (card?.dataset.busy === 'true') return;
  if (card) card.dataset.busy = 'true';

  const list = getMinuman();
  const m = list.find(x => x.id === minumanId);
  if (!m) {
    if (card) card.dataset.busy = 'false';
    return;
  }
  const kasirBtn = document.querySelector('#kasir-toggle-minuman .pay-btn.active');
  const shift = kasirBtn ? kasirBtn.dataset.kasir : 'Admin Siang';
  const kasir = `${shift} · ${currentUser.nama}`;
  const hargaSatuan = Number(m.harga);
  if (!Number.isSafeInteger(hargaSatuan) || hargaSatuan <= 0) {
    toast('Harga minuman tidak valid', true);
    return;
  }
  const day = getDayData(tanggalAktif);
  if (!Array.isArray(day.minuman)) day.minuman = [];
  const sale = {
      id: uid(),
      jam: jamSekarang(),
      minumanId,
      nama: m.nama,
      jumlah: 1,
      hargaSatuan,
      kasir,
      petugas: currentUser.nama,
      total: hargaSatuan
  };
  day.minuman.push(sale);

  if (card) {
    const qtyEl = card.querySelector('.msc-qty');
    const totalEl = card.querySelector('.msc-total');
    const oldQty = Number(qtyEl?.textContent) || 0;
    const sales = day.minuman.filter(s => s.minumanId === minumanId);
    const optimisticTotal = sales.reduce((sum, s) => sum + Number(s.total || 0), 0);
    if (qtyEl) qtyEl.textContent = String(oldQty + 1);
    if (totalEl) totalEl.textContent = fmtRupiah(optimisticTotal);
    card.classList.remove('is-tapped');
    void card.offsetWidth;
    card.classList.add('is-tapped');
  }

  const tbody = document.querySelector('#tabel-minuman-jual tbody');
  const emptyMsg = document.getElementById('empty-minuman');
  if (tbody) {
    if (emptyMsg) emptyMsg.style.display = 'none';
    const row = document.createElement('tr');
    row.innerHTML = `
      <td>${escapeHtml(sale.jam)}</td>
      <td>${escapeHtml(sale.nama)}</td>
      <td>1x</td>
      <td><span class="pill-kasir">${escapeHtml(sale.kasir || '-')}</span></td>
      <td>${fmtRupiah(sale.total)}</td>
      <td><button class="btn-del" data-id="${escapeHtml(sale.id)}"><i class="fa-solid fa-trash"></i></button></td>
    `;
    tbody.prepend(row);
    const newDeleteButton = row.querySelector('.btn-del');
    newDeleteButton?.addEventListener('click', async () => {
      const d = getDayData(tanggalAktif);
      d.minuman = d.minuman.filter(s => s.id !== sale.id);
      try {
        await saveDayData(tanggalAktif, d);
        row.remove();
        const jumlahEl = document.getElementById('jumlah-minuman');
        if (jumlahEl) {
          const current = Number(String(jumlahEl.textContent).match(/\d+/)?.[0] || 0);
          jumlahEl.textContent = Math.max(0, current - 1) + ' transaksi';
        }
        renderPenjualanMinuman();
        toast('Penjualan dihapus');
      } catch (error) {
        toast('Penjualan belum bisa dihapus dari cloud', true);
      }
    });
    const jumlahEl = document.getElementById('jumlah-minuman');
    if (jumlahEl) {
      const current = Number(String(jumlahEl.textContent).match(/\d+/)?.[0] || 0);
      jumlahEl.textContent = (current + 1) + ' transaksi';
    }
  }

  try {
    await saveDayData(tanggalAktif, day);
  } catch (error) {
    day.minuman = day.minuman.filter(s => s.id !== sale.id);
    renderPenjualanMinuman();
    toast('Penjualan gagal disimpan. Periksa penyimpanan perangkat lalu coba lagi.', true);
    if (card) card.dataset.busy = 'false';
    return;
  }

  setTimeout(() => {
    if (card) card.dataset.busy = 'false';
  }, 220);
  toast('+1 ' + m.nama + ' tercatat');
}

function renderPenjualanMinuman() {
  const day = getDayData(tanggalAktif);
  const tbody = document.querySelector('#tabel-minuman-jual tbody');
  const emptyMsg = document.getElementById('empty-minuman');

  document.getElementById('jumlah-minuman').textContent = day.minuman.length + ' transaksi';

  if (!day.minuman.length) {
    tbody.innerHTML = '';
    emptyMsg.style.display = 'block';
  } else {
    emptyMsg.style.display = 'none';
    tbody.innerHTML = day.minuman.slice().reverse().map(m => `
      <tr>
        <td>${m.jam}</td>
        <td>${escapeHtml(m.nama)}</td>
        <td>${m.jumlah}x</td>
        <td><span class="pill-kasir">${escapeHtml(m.kasir || '-')}</span></td>
        <td>${fmtRupiah(m.total)}</td>
        <td><button class="btn-del" data-id="${escapeHtml(m.id)}"><i class="fa-solid fa-trash"></i></button></td>
      </tr>
    `).join('');

    tbody.querySelectorAll('.btn-del').forEach(btn => {
      btn.addEventListener('click', async () => {
        const d = getDayData(tanggalAktif);
        d.minuman = d.minuman.filter(m => m.id !== btn.dataset.id);
        try { await saveDayData(tanggalAktif, d); } catch (error) { toast('Penjualan belum bisa dihapus dari cloud', true); return; }
        renderPenjualanMinuman();
        toast('Penjualan dihapus');
      });
    });
  }

  // Summary per jenis minuman (jumlah terjual hari ini) + tombol tap cepat +1
  const master = getMinuman();
  const summaryEl = document.getElementById('minuman-summary');
  if (!master.length) {
    summaryEl.innerHTML = '<p class="empty-msg">Belum ada minuman di daftar. Tambahkan lewat tab Pengaturan.</p>';
    return;
  }
  summaryEl.innerHTML = master.map(m => {
    const sales = day.minuman.filter(s => s.minumanId === m.id);
    const qty = sales.reduce((a, s) => a + s.jumlah, 0);
    const total = sales.reduce((a, s) => a + s.total, 0);
    return `
      <button type="button" class="minuman-summary-card" data-id="${escapeHtml(m.id)}" title="Tap untuk +1 ${escapeHtml(m.nama)}">
        <span class="msc-tap"><i class="fa-solid fa-plus"></i></span>
        <span class="msc-nama">${escapeHtml(m.nama)}</span>
        <span class="msc-qty">${qty}</span>
        <span class="msc-total">${fmtRupiah(total)}</span>
      </button>
    `;
  }).join('');

  summaryEl.querySelectorAll('.minuman-summary-card').forEach(card => {
    card.addEventListener('click', () => catatMinumanCepat(card.dataset.id, card));
  });
}

/* ---------------- FORM PENGELUARAN ---------------- */
function initFormPengeluaran() {
  document.querySelectorAll('#kategori-toggle-pengeluaran .pay-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#kategori-toggle-pengeluaran .pay-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      document.getElementById('input-kategori-pengeluaran').value = btn.dataset.kategori;
    });
  });

  document.getElementById('form-pengeluaran').addEventListener('submit', async (e) => {
    e.preventDefault();
    const kategori = document.getElementById('input-kategori-pengeluaran').value;
    const ket = document.getElementById('input-ket-pengeluaran').value.trim();
    const jumlah = Number(document.getElementById('input-jumlah-pengeluaran').value);
    if (!ket || jumlah < 0) {
      toast('Isi keterangan dan jumlah dengan benar', true);
      return;
    }
    const day = getDayData(tanggalAktif);
    day.pengeluaran.push({ id: uid(), jam: jamSekarang(), kategori, keterangan: ket, jumlah, kasir: currentUser.nama });
    const button = e.currentTarget.querySelector('[type="submit"]');
    try { await withButtonFeedback(button, () => saveDayData(tanggalAktif, day)); } catch (error) { toast('Pengeluaran belum tersimpan di cloud. Coba lagi.', true); return; }
    document.getElementById('input-ket-pengeluaran').value = '';
    document.getElementById('input-jumlah-pengeluaran').value = '';
    renderPengeluaran();
    toast('Pengeluaran tersimpan');
  });
}

function renderPengeluaran() {
  const day = getDayData(tanggalAktif);
  const tbody = document.querySelector('#tabel-pengeluaran tbody');
  const emptyMsg = document.getElementById('empty-pengeluaran');

  document.getElementById('jumlah-pengeluaran').textContent = day.pengeluaran.length + ' item';

  const totalGorEl = document.getElementById('stat-pengeluaran-gor');
  const totalMinumanEl = document.getElementById('stat-pengeluaran-minuman');
  const totalGor = day.pengeluaran.filter(p => (p.kategori || 'GOR') === 'GOR').reduce((a, p) => a + p.jumlah, 0);
  const totalMinuman = day.pengeluaran.filter(p => p.kategori === 'Minuman').reduce((a, p) => a + p.jumlah, 0);
  if (totalGorEl) totalGorEl.textContent = fmtRupiah(totalGor);
  if (totalMinumanEl) totalMinumanEl.textContent = fmtRupiah(totalMinuman);

  if (!day.pengeluaran.length) {
    tbody.innerHTML = '';
    emptyMsg.style.display = 'block';
    return;
  }
  emptyMsg.style.display = 'none';

  tbody.innerHTML = day.pengeluaran.slice().reverse().map(p => {
    const kat = p.kategori || 'GOR';
    return `
    <tr>
      <td>${p.jam}</td>
      <td><span class="pill-kategori ${escapeHtml(kat)}">${escapeHtml(kat)}</span></td>
      <td>${escapeHtml(p.keterangan)}</td>
      <td>${fmtRupiah(p.jumlah)}</td>
      <td><button class="btn-del" data-id="${escapeHtml(p.id)}"><i class="fa-solid fa-trash"></i></button></td>
    </tr>
  `;
  }).join('');

  tbody.querySelectorAll('.btn-del').forEach(btn => {
    btn.addEventListener('click', async () => {
      const d = getDayData(tanggalAktif);
      d.pengeluaran = d.pengeluaran.filter(p => p.id !== btn.dataset.id);
      try { await saveDayData(tanggalAktif, d); } catch (error) { toast('Pengeluaran belum bisa dihapus dari cloud', true); return; }
      renderPengeluaran();
      toast('Pengeluaran dihapus');
    });
  });
}

/* ---------------- REKAP ---------------- */
function hitungRingkasan(tanggal) {
  const day = getDayData(tanggal);

  const totalCash = day.transaksi.reduce((total, t) => {
    const dp = typeof t.dp === 'number' ? t.dp : Number(t.total) || 0;
    const pelunasan = Number(t.pelunasan) || 0;
    return total + (t.metode === 'Cash' ? dp : 0) + ((t.metodePelunasan || t.metode) === 'Cash' ? pelunasan : 0);
  }, 0);
  const totalQris = day.transaksi.reduce((total, t) => {
    const dp = typeof t.dp === 'number' ? t.dp : Number(t.total) || 0;
    const pelunasan = Number(t.pelunasan) || 0;
    return total + (t.metode === 'QRIS' ? dp : 0) + ((t.metodePelunasan || t.metode) === 'QRIS' ? pelunasan : 0);
  }, 0);
  const totalGor = totalCash + totalQris;

  const kasirGor = {};
  day.transaksi.forEach(t => {
    const k = t.kasir || 'Tanpa Kasir';
    const dp = typeof t.dp === 'number' ? t.dp : Number(t.total) || 0;
    kasirGor[k] = (kasirGor[k] || 0) + dp + (Number(t.pelunasan) || 0);
  });

  const futsalDepan = day.transaksi.filter(t => {
    const namaLapangan = String(t.lapangan || '').toLowerCase();
    return namaLapangan.includes('futsal') && (namaLapangan.includes('1') || namaLapangan.includes('depan'));
  }).length;
  const futsalBelakang = day.transaksi.filter(t => {
    const namaLapangan = String(t.lapangan || '').toLowerCase();
    return namaLapangan.includes('futsal') && (namaLapangan.includes('2') || namaLapangan.includes('belakang'));
  }).length;
  const badminton = day.transaksi.filter(t => /badminton/i.test(t.lapangan)).length;
  const totalBooking = day.transaksi.length;
  const jumlahPengeluaran = day.pengeluaran.length;

  const totalMinuman = day.minuman.reduce((a, m) => a + m.total, 0);
  const perMinuman = {};
  day.minuman.forEach(m => {
    if (!perMinuman[m.nama]) perMinuman[m.nama] = { qty: 0, total: 0 };
    perMinuman[m.nama].qty += m.jumlah;
    perMinuman[m.nama].total += m.total;
  });
  const totalBotolMinuman = day.minuman.reduce((a, m) => a + m.jumlah, 0);

  const totalPemasukan = totalGor + totalMinuman;

  const pengeluaranGor = day.pengeluaran.filter(p => (p.kategori || 'GOR') === 'GOR').reduce((a, p) => a + p.jumlah, 0);
  const pengeluaranMinuman = day.pengeluaran.filter(p => p.kategori === 'Minuman').reduce((a, p) => a + p.jumlah, 0);
  const totalPengeluaran = pengeluaranGor + pengeluaranMinuman;

  const currentHour = new Date().getHours();
  const adminUpload = currentHour >= 16 ? 'Admin Malam' : 'Admin Siang';

  return {
    tanggal,
    jumlahBooking: totalBooking,
    futsalDepan, futsalBelakang, badminton,
    totalCash, totalQris, totalGor, kasirGor,
    totalMinuman, perMinuman, totalBotolMinuman,
    totalPemasukan, totalPengeluaran,
    pengeluaranGor, pengeluaranMinuman,
    jumlahPengeluaran: day.pengeluaran.length,
    labaGor: totalGor - pengeluaranGor,
    labaMinuman: totalMinuman - pengeluaranMinuman,
    labaBersih: totalPemasukan - totalPengeluaran,
    adminUpload,
    bersih: totalPemasukan - totalPengeluaran
  };
}

function renderRekap() {
  const r = hitungRingkasan(tanggalAktif);

  document.getElementById('rekap-booking').textContent = r.jumlahBooking;
  document.getElementById('rekap-pemasukan').textContent = fmtRupiah(r.totalPemasukan);
  document.getElementById('rekap-pengeluaran').textContent = fmtRupiah(r.totalPengeluaran);
  document.getElementById('rekap-bersih').textContent = fmtRupiah(r.bersih);
  document.getElementById('rekap-jumlah-transaksi').textContent = `Futsal Depan: ${r.futsalDepan} · Futsal Belakang: ${r.futsalBelakang} · Badminton: ${r.badminton}`;

  document.getElementById('rekap-gor-total').textContent = fmtRupiah(r.totalGor);
  document.getElementById('rekap-cash').textContent = fmtRupiah(r.totalCash);
  document.getElementById('rekap-qris').textContent = fmtRupiah(r.totalQris);

  const kasirRows = Object.keys(r.kasirGor).length
    ? Object.entries(r.kasirGor).map(([k, v]) => `<div class="split-row"><span>${k}</span><span>${fmtRupiah(v)}</span></div>`).join('')
    : '<div class="split-row"><span>Belum ada booking</span><span>Rp 0</span></div>';
  document.getElementById('rekap-kasir-gor').innerHTML = kasirRows;

  document.getElementById('rekap-minuman-total').textContent = fmtRupiah(r.totalMinuman);
  const minumanRows = Object.keys(r.perMinuman).length
    ? Object.entries(r.perMinuman).map(([nama, v]) => `<div class="split-row"><span>${nama} (${v.qty}x)</span><span>${fmtRupiah(v.total)}</span></div>`).join('')
    : '<div class="split-row"><span>Belum ada penjualan</span><span>Rp 0</span></div>';
  document.getElementById('rekap-per-minuman').innerHTML = minumanRows;

  document.getElementById('rekap-pengeluaran-gor').textContent = '- ' + fmtRupiah(r.pengeluaranGor);
  document.getElementById('rekap-laba-gor').textContent = fmtRupiah(r.labaGor);
  document.getElementById('rekap-pengeluaran-minuman').textContent = '- ' + fmtRupiah(r.pengeluaranMinuman);
  document.getElementById('rekap-laba-minuman').textContent = fmtRupiah(r.labaMinuman);

  const tgl = new Date(tanggalAktif + 'T00:00:00');
  document.getElementById('rekap-tanggal-label').textContent =
    tgl.toLocaleDateString('id-ID', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  document.getElementById('rekap-jumlah-transaksi').textContent =
    `${r.jumlahBooking} booking · ${day_count_minuman(r)} minuman terjual · ${r.jumlahPengeluaran} pengeluaran`;

  renderLiveBookingRekap();
}

function day_count_minuman(r) {
  return r.totalBotolMinuman;
}

function renderRekapMingguan() {
  const tbody = document.querySelector('#tabel-mingguan tbody');
  const rows = [];
  for (let i = 6; i >= 0; i--) {
    const tgl = addDays(tanggalAktif, -i);
    rows.push(hitungRingkasan(tgl));
  }
  tbody.innerHTML = rows.map(r => {
    const tglObj = new Date(r.tanggal + 'T00:00:00');
    const label = tglObj.toLocaleDateString('id-ID', { weekday: 'short', day: 'numeric', month: 'short' });
    const isActive = r.tanggal === tanggalAktif;
    return `
      <tr style="${isActive ? 'background:var(--c-primary-light)' : ''}">
        <td>${label}</td>
        <td>${r.jumlahBooking}</td>
        <td>${fmtRupiah(r.totalGor)}</td>
        <td>${fmtRupiah(r.totalMinuman)}</td>
        <td>${fmtRupiah(r.totalPengeluaran)}</td>
        <td>${fmtRupiah(r.bersih)}</td>
      </tr>
    `;
  }).join('');
}

/* ---------------- GOOGLE SHEETS ---------------- */
function normalizeSheetUrl(rawUrl) {
  if (!rawUrl) return '';
  let value = String(rawUrl).trim();
  value = value.replace(/^['"]+|['"]+$/g, '');
  value = value.replace(/[,;]+$/g, '');

  const urlMatch = value.match(/https?:\/\/[^\s,;]+/i);
  if (urlMatch) {
    value = urlMatch[0];
  } else {
    const idMatch = value.match(/(AKfycb[a-zA-Z0-9_-]+)/);
    if (idMatch) {
      value = `https://script.google.com/macros/s/${idMatch[1]}/exec`;
    }
  }
  return value;
}

function normalizeSpreadsheetTarget(raw) {
  if (!raw) return '';
  let value = String(raw).trim();
  value = value.replace(/^['"]+|['"]+$/g, '');
  value = value.replace(/[,;]+$/g, '');
  const docsMatch = value.match(/https?:\/\/docs\.google\.com\/spreadsheets\/d\/([^/\s?#]+)/i);
  if (docsMatch) return docsMatch[1];
  const genericMatch = value.match(/\/d\/([^/\s?#]+)/i);
  if (genericMatch) return genericMatch[1];
  return value;
}

function isValidSpreadsheetTarget(value) {
  if (!value) return true;
  const normalized = normalizeSpreadsheetTarget(value);
  if (!normalized) return false;
  if (/^https?:\/\/script\.google\.com\/macros\/s\/[a-zA-Z0-9_-]+\/exec$/i.test(normalized)) return false;
  if (/^AKfycb[a-zA-Z0-9_-]+$/i.test(normalized)) return false;
  return /^[a-zA-Z0-9-_]{20,}$/.test(normalized);
}

function isValidSheetUrl(url) {
  const normalized = normalizeSheetUrl(url);
  if (!normalized) return false;
  try {
    const parsed = new URL(normalized);
    return ['http:', 'https:'].includes(parsed.protocol) &&
      parsed.hostname === 'script.google.com' &&
      /\/macros\/s\/[^/]+\/exec$/i.test(parsed.pathname);
  } catch {
    return false;
  }
}

function initFormSheets() {
  const input = document.getElementById('input-sheets-url');
  const spreadsheetInput = document.getElementById('input-spreadsheet-target');
  input.value = getSheetUrl();
  spreadsheetInput.value = getSpreadsheetTarget();
  document.getElementById('form-sheets').addEventListener('submit', (e) => {
    e.preventDefault();
    const value = normalizeSheetUrl(input.value);
    if (value && !isValidSheetUrl(value)) {
      toast('URL Google Apps Script tidak valid', true);
      return;
    }
    const spreadsheetValue = normalizeSpreadsheetTarget(spreadsheetInput.value);
    if (!isValidSpreadsheetTarget(spreadsheetInput.value)) {
      toast('Target spreadsheet tidak valid. Masukkan ID atau URL Google Sheets, bukan Apps Script.', true);
      return;
    }
    saveSheetUrl(value);
    saveSpreadsheetTarget(spreadsheetValue);
    input.value = value || getSheetUrl();
    spreadsheetInput.value = getSpreadsheetTarget();
    toast('URL Apps Script dan target spreadsheet disimpan');
  });
}

function initBtnTestSheets() {
  const btn = document.getElementById('btn-test-sheets');
  if (!btn) return;
  btn.addEventListener('click', async () => {
    const url = getSheetUrl();
    const statusEl = document.getElementById('sheets-status');
    if (!url) {
      statusEl.textContent = '⚠ Isi dulu URL Google Apps Script.';
      statusEl.classList.remove('ok');
      toast('URL Google Apps Script belum diisi', true);
      return;
    }
    if (!isValidSheetUrl(url)) {
      statusEl.textContent = '⚠ URL Google Apps Script tidak valid.';
      statusEl.classList.remove('ok');
      toast('URL Google Apps Script tidak valid', true);
      return;
    }
    statusEl.textContent = 'Menguji koneksi...';
    statusEl.classList.remove('ok');
    try {
      const response = await fetch(url, { method: 'GET', mode: 'cors', headers: { 'Accept': 'application/json' } });
      const text = await response.text();
      let result = {};
      try { result = text ? JSON.parse(text) : {}; } catch (_) {}
      if (!response.ok || result.status !== 'ok') {
        throw new Error(result.message || 'Tidak ada respons valid');
      }
      statusEl.textContent = '✔ Koneksi berhasil. Apps Script aktif.';
      statusEl.classList.add('ok');
      toast('Koneksi Apps Script berhasil');
    } catch (err) {
      statusEl.textContent = '⚠ Koneksi gagal. Cek URL, deploy, dan akses web app.';
      statusEl.classList.remove('ok');
      toast('Koneksi Apps Script gagal', true);
    }
  });
}

function initBtnKirimSheets() {
  document.getElementById('btn-kirim-sheets').addEventListener('click', async () => {
    const url = getSheetUrl();
    const statusEl = document.getElementById('sheets-status');
    if (!url) {
      statusEl.textContent = '⚠ Isi dulu URL Google Sheets di tab Pengaturan → Pengaturan Google Sheets.';
      statusEl.classList.remove('ok');
      toast('URL Google Sheets belum diisi', true);
      return;
    }
    if (!isValidSheetUrl(url)) {
      statusEl.textContent = '⚠ URL Google Apps Script tidak valid.';
      statusEl.classList.remove('ok');
      toast('URL Google Apps Script tidak valid', true);
      return;
    }
    if (typeof fetch !== 'function') {
      statusEl.textContent = '⚠ Browser ini tidak mendukung pengiriman data.';
      statusEl.classList.remove('ok');
      return;
    }

    const day = getDayData(tanggalAktif);
    const r = hitungRingkasan(tanggalAktif);
    const spreadsheetTarget = getSpreadsheetTarget();
    if (spreadsheetTarget && !isValidSpreadsheetTarget(spreadsheetTarget)) {
      statusEl.textContent = '⚠ Target spreadsheet tidak valid. Masukkan ID atau URL Google Sheets, bukan Apps Script.';
      statusEl.classList.remove('ok');
      toast('Target spreadsheet tidak valid', true);
      return;
    }
    const payload = {
      token: cloudToken,
      tanggal: tanggalAktif,
      futsalDepanCount: r.futsalDepan,
      futsalBelakangCount: r.futsalBelakang,
      badmintonCount: r.badminton,
      totalBooking: r.jumlahBooking,
      totalGor: r.totalGor,
      totalMinuman: r.totalMinuman,
      totalPemasukan: r.totalPemasukan,
      totalPengeluaran: r.totalPengeluaran,
      labaBersih: r.labaBersih,
      adminUpload: r.adminUpload,
      spreadsheetId: spreadsheetTarget && !spreadsheetTarget.includes('http') ? spreadsheetTarget : '',
      spreadsheetUrl: spreadsheetTarget && spreadsheetTarget.includes('http') ? spreadsheetTarget : ''
    };
    statusEl.textContent = 'Mengirim data...';
    statusEl.classList.remove('ok');
    try {
      const response = await fetch(url, {
        method: 'POST',
        mode: 'cors',
        headers: { 'Content-Type': 'text/plain;charset=UTF-8', 'Accept': 'application/json' },
        body: JSON.stringify(payload)
      });
      const text = await response.text();
      let result = {};
      try { result = text ? JSON.parse(text) : {}; } catch (_) {}
      if (!response.ok || result.status !== 'ok') {
        const serverMessage = result.message || text || 'Respons server tidak valid';
        throw new Error(serverMessage);
      }
      statusEl.textContent = '✔ Rekap terkirim ke Google Sheets.';
      statusEl.classList.add('ok');
      toast('Rekap terkirim ke Google Sheets');
    } catch (err) {
      const message = err.message || 'Gagal mengirim ke Google Sheets';
      statusEl.textContent = `⚠ Gagal mengirim: ${message}`;
      statusEl.classList.remove('ok');
      toast(`Gagal mengirim ke Google Sheets: ${message}`, true);
    }
  });
}

/* ---------------- WELCOME MESSAGE ---------------- */
const LS_WELCOME = 'kasir_welcome_last_date';

function sapaanWaktu() {
  const h = new Date().getHours();
  if (h < 10) return 'Selamat Pagi';
  if (h < 15) return 'Selamat Siang';
  if (h < 18) return 'Selamat Sore';
  return 'Selamat Malam';
}

const QUOTE_HARIAN = [
  'Lapangan rapi, transaksi rapi, cuan pun rapi.',
  'Setiap slot yang terisi adalah rezeki hari ini.',
  'Kasir cermat, laporan akurat.',
  'Semangat jaga shift, GOR menanti pelanggan!',
  'Booking lancar, pelanggan senang, bisnis berkembang.'
];

function showWelcome() {
  const today = todayStr();
  if (localStorage.getItem(LS_WELCOME) === today) return;

  const root = document.getElementById('welcome-root');
  const quote = QUOTE_HARIAN[Math.floor(Math.random() * QUOTE_HARIAN.length)];
  const tglLabel = new Date().toLocaleDateString('id-ID', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });

  root.innerHTML = `
    <div class="welcome-overlay" id="welcome-overlay">
      <div class="welcome-box">
        <span class="welcome-mark"><i class="fa-solid fa-volleyball"></i></span>
        <p class="welcome-eyebrow">${tglLabel}</p>
        <h1>${sapaanWaktu()}!</h1>
        <p class="welcome-sub">Selamat bertugas di <strong>Dzikra Sport Center</strong>. Semoga lancar sepanjang shift.</p>
        <p class="welcome-quote">"${quote}"</p>
        <button type="button" class="btn-submit welcome-btn" id="btn-welcome-mulai">
          <i class="fa-solid fa-play"></i> Mulai Kerja
        </button>
      </div>
    </div>
  `;

  document.getElementById('btn-welcome-mulai').addEventListener('click', () => {
    localStorage.setItem(LS_WELCOME, today);
    const overlay = document.getElementById('welcome-overlay');
    overlay.classList.add('welcome-overlay--out');
    setTimeout(() => { root.innerHTML = ''; }, 250);
  });
}

function parseLegacyValue(key, fallback) {
  const raw = localStorage.getItem(key);
  return raw ? JSON.parse(raw) : fallback;
}

async function migrateLegacyData() {
  const legacyData = parseLegacyValue(LS_DATA, {});
  const legacyLapangan = parseLegacyValue(LS_LAPANGAN, []);
  let legacyMinuman = parseLegacyValue(LS_MINUMAN, []);
  legacyMinuman = legacyMinuman.map(item => {
    if (item.satuan !== undefined || item.hargaKotak !== undefined || item.hargaSatuan !== undefined) {
      return { id: item.id, nama: item.nama, harga: item.harga || item.hargaSatuan || item.hargaKotak || 0 };
    }
    return item;
  });

  if (legacyLapangan.length || legacyMinuman.length) {
    await cloudRequest('migrate', { legacy: { lapangan: legacyLapangan, minuman: legacyMinuman } });
  }
  for (const [date, day] of Object.entries(legacyData)) {
    const collections = ['transaksi', 'pengeluaran', 'minuman'];
    const records = collections.map(collection => Array.isArray(day[collection]) ? day[collection] : []);
    const count = Math.max(...records.map(items => items.length));
    for (let offset = 0; offset < count; offset += 100) {
      const batch = Object.assign({}, day);
      collections.forEach((collection, index) => {
        batch[collection] = records[index].slice(offset, offset + 100);
      });
      await cloudRequest('migrate', { legacy: { data: { [date]: batch } } });
    }
  }
  localStorage.removeItem(LS_LAPANGAN);
  localStorage.removeItem(LS_MINUMAN);
  localStorage.removeItem(LS_DATA);
}

function escapeHtml(value) {
  return String(value || '').replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[character]);
}

function requestEmployeeLogin(errorMessage = '') {
  const root = document.getElementById('welcome-root');
  const app = document.getElementById('app');
  app.hidden = true;
  root.innerHTML = `
    <div class="login-overlay">
      <form class="login-box" id="login-form" autocomplete="on">
        <span class="login-mark"><i class="fa-solid fa-volleyball"></i></span>
        <p class="login-eyebrow">Dzikra Sport Center</p>
        <h1>Login Kasir</h1>
        <label for="login-username">Username</label>
        <input id="login-username" name="username" type="text" autocomplete="username" required>
        <label for="login-password">Password</label>
        <input id="login-password" name="password" type="password" autocomplete="current-password" required>
        <p class="login-error" id="login-error">${errorMessage ? escapeHtml(errorMessage) : ''}</p>
        <button class="btn-submit" type="submit"><i class="fa-solid fa-right-to-bracket"></i> Masuk</button>
      </form>
    </div>
  `;

  return new Promise(resolve => {
    const form = root.querySelector('#login-form');
    const button = form.querySelector('[type="submit"]');
    const errorEl = form.querySelector('#login-error');
    form.querySelector('#login-username').focus();
    form.addEventListener('submit', async event => {
      event.preventDefault();
      button.disabled = true;
      errorEl.textContent = 'Memeriksa akun dan koneksi...';
      try {
        const result = await cloudRequest('login', {
          username: form.elements.username.value.trim(),
          password: form.elements.password.value
        }, true);
        cloudToken = result.result.token;
        currentUser = result.result.user;
        sessionStorage.setItem(CLOUD_TOKEN_KEY, cloudToken);
        sessionStorage.setItem(CLOUD_TOKEN_KEY + '_user', JSON.stringify(currentUser));
        resolve();
      } catch (error) {
        errorEl.textContent = error.message || 'Login gagal. Periksa koneksi dan akun.';
        button.disabled = false;
        form.elements.password.value = '';
        form.elements.password.focus();
      }
    });
  });
}

async function loadCloudDay(date) {
  const result = await cloudRequest('load', { date });
  applyCloudResponse(result.state, date);
}

async function refreshCloudDay() {
  if (!cloudReady || document.visibilityState === 'hidden') return;
  try {
    const pendingDates = new Set(Array.from(pendingCloudOps.values()).map(operation => operation.date || ''));
    for (const date of pendingDates) await enqueueCloudChanges([], date);
    const oldCatalog = JSON.stringify([cloudState.lapangan, cloudState.minuman]);
    const activeDate = tanggalAktif;
    const oldDay = JSON.stringify(cloudState.data[activeDate] || emptyDayData());
    await loadCloudDay(activeDate);
    let catalogChanged = false;
    if (oldCatalog !== JSON.stringify([cloudState.lapangan, cloudState.minuman])) {
      catalogChanged = true;
      renderTabelLapangan();
      renderDropdownLapangan();
      renderTabelMinumanSetting();
      renderDropdownMinuman();
    }
    const dayChanged = oldDay !== JSON.stringify(cloudState.data[activeDate] || emptyDayData());
    if (dayChanged) renderAllForTanggal();
    else if (catalogChanged) {
      renderLiveBooking();
      renderDropdownLapangan();
      renderRekap();
    }
  } catch (error) {
    if (/sesi login/i.test(error.message)) {
      sessionStorage.removeItem(CLOUD_TOKEN_KEY);
      sessionStorage.removeItem(CLOUD_TOKEN_KEY + '_user');
      window.location.reload();
    }
  }
}

async function ensureCloudDefaults() {
  if (!cloudState.lapangan.length) {
    const list = [
      { id: 'default-futsal-1', nama: 'Futsal 1', harga: 80000 },
      { id: 'default-futsal-2', nama: 'Futsal 2', harga: 60000 },
      { id: 'default-badminton-1', nama: 'Badminton 1', harga: 20000 },
      { id: 'default-badminton-2', nama: 'Badminton 2', harga: 20000 },
      { id: 'default-badminton-3', nama: 'Badminton 3', harga: 20000 }
    ];
    cloudState.lapangan = list;
    await saveLapangan(list);
  }
  if (!cloudState.minuman.length) {
    const list = [
      { id: 'default-teh-pucuk', nama: 'Teh Pucuk', harga: 5000 },
      { id: 'default-aqua', nama: 'Aqua', harga: 5000 },
      { id: 'default-linq', nama: 'Linq', harga: HARGA_LINQ_PER_KOTAK }
    ];
    cloudState.minuman = list;
    await saveMinuman(list);
  }
}

async function startCloudApp() {
  const app = document.getElementById('app');
  const root = document.getElementById('welcome-root');
  app.hidden = true;
  let loaded = false;
  let loginError = '';
  cloudToken = sessionStorage.getItem(CLOUD_TOKEN_KEY) || '';
  try { currentUser = JSON.parse(sessionStorage.getItem(CLOUD_TOKEN_KEY + '_user') || 'null'); } catch (_) { currentUser = null; }

  if (cloudToken && currentUser) {
    try {
      const result = await cloudRequest('load', { date: tanggalAktif });
      applyCloudResponse(result.state, tanggalAktif);
      loaded = true;
    } catch (error) {
      loginError = error.message || 'Sesi berakhir. Silakan login kembali.';
      sessionStorage.removeItem(CLOUD_TOKEN_KEY);
      sessionStorage.removeItem(CLOUD_TOKEN_KEY + '_user');
      cloudToken = '';
      currentUser = null;
    }
  }

  while (!loaded) {
    await requestEmployeeLogin(loginError);
    try {
      const result = await cloudRequest('load', { date: tanggalAktif });
      applyCloudResponse(result.state, tanggalAktif);
      loaded = true;
    } catch (error) {
      loginError = error.message || 'Tidak dapat memuat database cloud.';
      sessionStorage.removeItem(CLOUD_TOKEN_KEY);
      sessionStorage.removeItem(CLOUD_TOKEN_KEY + '_user');
      cloudToken = '';
    }
  }

  await migrateLegacyData();
  await loadCloudDay(tanggalAktif);
  await ensureCloudDefaults();
  cloudReady = true;
  root.innerHTML = '';
  app.hidden = false;

  initTabs();
  initTanggal();
  initFormTransaksi();
  initFormMinuman();
  initFormPengeluaran();
  initFormLapangan();
  initFormMinumanSetting();
  initFormSheets();
  initBtnTestSheets();
  initBtnKirimSheets();
  initHapusSemuaRiwayat();
  renderDropdownLapangan();
  renderTabelLapangan();
  renderDropdownMinuman();
  renderTabelMinumanSetting();
  refreshJamMulaiOptions();
  updatePreviewTotal();
  updatePreviewTotalMinuman();
  validateSlotPreview();
  syncDurasiChips();
  renderLiveBooking();
  renderTransaksi();
  renderPenjualanMinuman();
  renderPengeluaran();
  renderRekap();
  document.getElementById('btn-cetak').addEventListener('click', () => window.print());
  document.getElementById('fab-live').addEventListener('click', () => goToTab('live'));
  showWelcome();
  setInterval(refreshCloudDay, 60000);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') refreshCloudDay();
  });
}

/* ---------------- INIT ---------------- */
document.addEventListener('DOMContentLoaded', () => {
  startCloudApp().catch(error => {
    const root = document.getElementById('welcome-root');
    document.getElementById('app').hidden = true;
    root.innerHTML = `<div class="login-overlay"><div class="login-box"><h1>Database belum tersedia</h1><p>${escapeHtml(error.message || 'Periksa URL Apps Script dan konfigurasi akun.')}</p><button class="btn-submit" onclick="window.location.reload()">Coba lagi</button></div></div>`;
  });
});
