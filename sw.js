/**
 * Hilal & Sinan Nişan Davetiyesi — Arka Plan Medya Yükleyici (Service Worker)
 * ---------------------------------------------------------------------------
 * - IndexedDB tabanlı kalıcı yükleme kuyruğu
 * - 3 paralel işçi (CONCURRENCY = 3)
 * - Google Drive v3 Resumable Upload (8 MB parçalı aktarım, >50 MB video desteği)
 * - Background Sync API ('hilal-sinan-media-upload')
 * - Sekme kapansa bile arka planda devam & yeniden açılışta otomatik kurtarma
 * - Tamamlanan dosyanın Blob verisini IndexedDB'den anında temizleme
 */

const DB_NAME = 'HilalSinanAlbumDB';
const DB_VERSION = 1;
const STORE_QUEUE = 'queue';
const STORE_CONFIG = 'config';
const SYNC_TAG = 'hilal-sinan-media-upload';
const CONCURRENCY = 3;
const CHUNK_SIZE = 8 * 1024 * 1024; // 8 MB (Google Drive 256 KB katı kuralına tam uyumlu)
const MAX_ATTEMPTS = 5;

let activeQueuePromise = null;
let rerunRequested = false;

self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    self.clients.claim().then(() => recoverAndProcessQueue())
  );
});

self.addEventListener('sync', (event) => {
  if (event.tag === SYNC_TAG) {
    event.waitUntil(recoverAndProcessQueue());
  }
});

self.addEventListener('message', (event) => {
  const data = event.data || {};
  switch (data.type) {
    case 'START_UPLOAD_QUEUE':
    case 'RECOVER_QUEUE':
      event.waitUntil(recoverAndProcessQueue());
      break;
    case 'RETRY_FAILED':
      event.waitUntil(retryFailedItems().then(() => recoverAndProcessQueue()));
      break;
    case 'RESET_AND_RETRY_ALL':
      event.waitUntil(resetAllIncompleteItems().then(() => recoverAndProcessQueue()));
      break;
    case 'CLEAR_COMPLETED':
      event.waitUntil(clearCompletedItems().then(() => broadcastQueueState()));
      break;
    case 'CLEAR_ALL_QUEUE':
      event.waitUntil(clearAllQueueItems().then(() => broadcastQueueState()));
      break;
    case 'GET_STATUS':
      event.waitUntil(broadcastQueueState());
      break;
    default:
      break;
  }
});

/* ========================= IndexedDB Yardımcıları ========================= */

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (event) => {
      const db = event.target.result;
      if (!db.objectStoreNames.contains(STORE_QUEUE)) {
        const store = db.createObjectStore(STORE_QUEUE, { keyPath: 'id' });
        store.createIndex('status', 'status', { unique: false });
        store.createIndex('createdAt', 'createdAt', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_CONFIG)) {
        db.createObjectStore(STORE_CONFIG, { keyPath: 'key' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function getConfig() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_CONFIG, 'readonly');
    const req = tx.objectStore(STORE_CONFIG).get('settings');
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

async function getAllQueueItems() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_QUEUE, 'readonly');
    const req = tx.objectStore(STORE_QUEUE).getAll();
    req.onsuccess = () => {
      const items = req.result || [];
      items.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
      resolve(items);
    };
    req.onerror = () => reject(req.error);
  });
}

async function getQueueItem(id) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_QUEUE, 'readonly');
    const req = tx.objectStore(STORE_QUEUE).get(id);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

async function putQueueItem(item) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_QUEUE, 'readwrite');
    tx.objectStore(STORE_QUEUE).put(item);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function deleteQueueItem(id) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_QUEUE, 'readwrite');
    tx.objectStore(STORE_QUEUE).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function resetStalledUploadingItems() {
  const items = await getAllQueueItems();
  const now = Date.now();
  let changed = false;
  for (const item of items) {
    // Aktif çalışan kuyruk yokken 'uploading' kalmış tüm öğeler yarım kalmıştır; anında 'pending' yap
    if (item.status === 'uploading') {
      item.status = 'pending';
      item.uploadUrl = null;
      item.uploadedBytes = 0;
      item.progress = 0;
      item.error = null;
      item.updatedAt = now;
      await putQueueItem(item);
      changed = true;
    }
  }
  return changed;
}

async function resetAllIncompleteItems() {
  const items = await getAllQueueItems();
  const now = Date.now();
  for (const item of items) {
    if (item.status !== 'completed' && item.blob) {
      item.status = 'pending';
      item.attempts = 0;
      item.error = null;
      item.uploadUrl = null;
      item.uploadedBytes = 0;
      item.progress = 0;
      item.updatedAt = now;
      await putQueueItem(item);
    }
  }
  await broadcastQueueState();
}

async function clearAllQueueItems() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_QUEUE, 'readwrite');
    tx.objectStore(STORE_QUEUE).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function retryFailedItems() {
  const items = await getAllQueueItems();
  for (const item of items) {
    if (item.status === 'error' && item.blob) {
      item.status = 'pending';
      item.attempts = 0;
      item.error = null;
      item.uploadUrl = null;
      item.uploadedBytes = 0;
      item.progress = 0;
      item.updatedAt = Date.now();
      await putQueueItem(item);
    }
  }
}

async function clearCompletedItems() {
  const items = await getAllQueueItems();
  for (const item of items) {
    if (item.status === 'completed') {
      await deleteQueueItem(item.id);
    }
  }
}

/* ========================= Kuyruk İşleme Motoru ========================= */

function recoverAndProcessQueue() {
  if (activeQueuePromise) {
    rerunRequested = true;
    return activeQueuePromise;
  }

  activeQueuePromise = (async () => {
    try {
      await resetStalledUploadingItems();
      do {
        rerunRequested = false;
        await runWorkerPool();
      } while (rerunRequested);
    } finally {
      activeQueuePromise = null;
    }
  })();

  return activeQueuePromise;
}

async function runWorkerPool() {
  const existingItems = await getAllQueueItems();
  const hasWork = existingItems.some((it) => it.status === 'pending');
  if (!hasWork) {
    return;
  }

  const config = await getConfig();
  if (!config || !config.appsScriptUrl || config.appsScriptUrl.includes('BURAYA_APPS_SCRIPT')) {
    await broadcastQueueState('Apps Script URL henüz yapılandırılmamış.');
    return;
  }

  const claimedIds = new Set();

  async function claimNextPendingItem() {
    const items = await getAllQueueItems();
    const next = items.find((it) => it.status === 'pending' && !claimedIds.has(it.id));
    if (!next) return null;

    claimedIds.add(next.id);
    next.status = 'uploading';
    next.error = null;
    next.updatedAt = Date.now();
    await putQueueItem(next);
    await broadcastQueueState();
    return next;
  }

  async function worker() {
    while (true) {
      const item = await claimNextPendingItem();
      if (!item) break;
      await uploadSingleItem(item, config);
    }
  }

  const workers = Array.from({ length: CONCURRENCY }, () => worker());
  await Promise.all(workers);

  // Yeniden denenecek öğe kaldıysa Background Sync kaydet
  const remaining = await getAllQueueItems();
  const hasPending = remaining.some((it) => it.status === 'pending');
  if (hasPending && self.registration && 'sync' in self.registration) {
    try {
      await self.registration.sync.register(SYNC_TAG);
    } catch (_) {
      // Background Sync desteklenmiyorsa yoksay
    }
  }

  await broadcastQueueState();
}

async function uploadSingleItem(item, config) {
  try {
    const freshItem = await getQueueItem(item.id);
    if (!freshItem || !freshItem.blob) {
      throw new Error('Dosya verisi bulunamadı.');
    }

    const blob = freshItem.blob;
    const totalSize = blob.size;
    const mimeType = freshItem.mimeType || blob.type || 'application/octet-stream';

    // 1. Google Drive Resumable Upload oturumu al (henüz yoksa)
    let uploadUrl = freshItem.uploadUrl;
    let uploadedBytes = freshItem.uploadedBytes || 0;

    if (!uploadUrl) {
      const session = await initDriveSession(config, {
        guestName: freshItem.guestName || 'Misafir',
        fileName: freshItem.fileName || 'medya',
        mimeType,
        fileSize: totalSize
      });
      uploadUrl = session.uploadUrl;
      freshItem.uploadUrl = uploadUrl;
      freshItem.driveFileName = session.fileName || freshItem.fileName;
      freshItem.updatedAt = Date.now();
      await putQueueItem(freshItem);
    }

    // 2. Dosyayı Google Drive'a doğrudan PUT ile aktar
    if (totalSize === 0 || totalSize <= CHUNK_SIZE) {
      await uploadWholeBlob(uploadUrl, blob, mimeType);
    } else {
      await uploadInChunks(freshItem, uploadUrl, blob, mimeType, uploadedBytes);
    }

    // 3. Başarılı: Blob verisini IndexedDB'den temizle ve tamamlandı olarak işaretle
    const doneItem = await getQueueItem(freshItem.id);
    if (doneItem) {
      doneItem.status = 'completed';
      doneItem.progress = 100;
      doneItem.uploadedBytes = totalSize;
      doneItem.blob = null; // Bellek / depolama temizliği
      doneItem.uploadUrl = null;
      doneItem.error = null;
      doneItem.completedAt = Date.now();
      doneItem.updatedAt = Date.now();
      await putQueueItem(doneItem);
    }

    await broadcastQueueState();
  } catch (err) {
    const failedItem = await getQueueItem(item.id);
    if (!failedItem) return;

    const attempts = (failedItem.attempts || 0) + 1;
    failedItem.attempts = attempts;
    failedItem.updatedAt = Date.now();
    failedItem.error = err && err.message ? err.message : 'Aktarım sırasında bir ağ hatası oluştu.';

    // Oturum süresi dolduysa URL'yi sıfırla
    if (err && err.resetSession) {
      failedItem.uploadUrl = null;
      failedItem.uploadedBytes = 0;
      failedItem.progress = 0;
    }

    if (attempts < MAX_ATTEMPTS && !(err && err.nonRetryable)) {
      failedItem.status = 'pending';
      await putQueueItem(failedItem);
      await broadcastQueueState();
      // Kısa üstel bekleme sonrası yeniden denenmesine izin ver
      await delay(Math.min(1500 * attempts, 6000));
      rerunRequested = true;
    } else {
      failedItem.status = 'error';
      await putQueueItem(failedItem);
      await broadcastQueueState();
    }
  }
}

async function initDriveSession(config, meta) {
  const origin = config.origin || self.location.origin;
  const response = await fetch(config.appsScriptUrl, {
    method: 'POST',
    // Apps Script CORS preflight (OPTIONS) tetiklememesi için text/plain kullanılır
    headers: {
      'Content-Type': 'text/plain;charset=utf-8'
    },
    redirect: 'follow',
    body: JSON.stringify({
      guestName: meta.guestName,
      fileName: meta.fileName,
      mimeType: meta.mimeType,
      fileSize: meta.fileSize,
      origin
    })
  });

  if (!response.ok) {
    throw new Error('Sunucu yanıt vermedi (HTTP ' + response.status + ')');
  }

  let data;
  try {
    data = await response.json();
  } catch (_) {
    throw new Error('Apps Script geçersiz JSON yanıtı döndürdü.');
  }

  if (!data || !data.ok || !data.uploadUrl) {
    const msg = (data && data.error) || 'Drive yükleme oturumu açılamadı.';
    const err = new Error(msg);
    if (msg.includes('HTTP 403') || msg.includes('HTTP 401') || msg.includes('DRIVE_FOLDER_ID')) {
      err.nonRetryable = true;
    }
    throw err;
  }

  return data;
}

async function uploadWholeBlob(uploadUrl, blob, mimeType) {
  const res = await fetch(uploadUrl, {
    method: 'PUT',
    headers: {
      'Content-Type': mimeType
    },
    body: blob
  });

  if (res.status === 404 || res.status === 410) {
    const err = new Error('Yükleme oturumu zaman aşımına uğradı.');
    err.resetSession = true;
    throw err;
  }

  if (!res.ok) {
    throw new Error('Drive dosya yükleme hatası (HTTP ' + res.status + ')');
  }
}

async function uploadInChunks(item, uploadUrl, blob, mimeType, startOffset) {
  const totalSize = blob.size;
  let offset = Math.max(0, startOffset || 0);

  while (offset < totalSize) {
    const end = Math.min(offset + CHUNK_SIZE, totalSize);
    const chunk = blob.slice(offset, end);
    const contentRange = `bytes ${offset}-${end - 1}/${totalSize}`;

    const res = await fetch(uploadUrl, {
      method: 'PUT',
      headers: {
        'Content-Type': mimeType,
        'Content-Range': contentRange
      },
      body: chunk
    });

    if (res.status === 200 || res.status === 201) {
      return;
    }

    if (res.status === 308) {
      // Google Drive 308 Resume Incomplete -> Range başlığı varsa gerçek ilerlemeyi al
      const rangeHeader = res.headers.get('Range');
      if (rangeHeader) {
        const match = rangeHeader.match(/bytes=\d+-(\d+)/);
        if (match && match[1]) {
          offset = parseInt(match[1], 10) + 1;
        } else {
          offset = end;
        }
      } else {
        offset = end;
      }

      const pct = Math.min(99, Math.round((offset / totalSize) * 100));
      item.uploadedBytes = offset;
      item.progress = pct;
      item.updatedAt = Date.now();
      await putQueueItem(item);
      await broadcastQueueState();
      continue;
    }

    if (res.status === 404 || res.status === 410) {
      const err = new Error('Parçalı yükleme oturumu sona erdi, yeniden başlatılıyor.');
      err.resetSession = true;
      throw err;
    }

    throw new Error('Parça aktarım hatası (HTTP ' + res.status + ')');
  }
}

/* ========================= İstemci Bildirimleri ========================= */

async function broadcastQueueState(warningMessage) {
  const clientsList = await self.clients.matchAll({ includeUncontrolled: true, type: 'window' });
  if (!clientsList || clientsList.length === 0) return;

  const items = await getAllQueueItems();
  const sanitized = items.map((it) => ({
    id: it.id,
    fileName: it.fileName,
    driveFileName: it.driveFileName || null,
    fileSize: it.fileSize,
    mimeType: it.mimeType,
    guestName: it.guestName,
    status: it.status,
    progress: it.progress || 0,
    attempts: it.attempts || 0,
    error: it.error || null,
    createdAt: it.createdAt || 0,
    completedAt: it.completedAt || null
  }));

  const payload = {
    type: 'QUEUE_UPDATE',
    items: sanitized,
    warning: warningMessage || null
  };

  for (const client of clientsList) {
    client.postMessage(payload);
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
