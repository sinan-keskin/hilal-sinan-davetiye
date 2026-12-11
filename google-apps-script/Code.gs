/**
 * ============================================================================
 * Hilal & Sinan Nişan Davetiyesi — Google Drive Resumable Upload Köprüsü
 * ============================================================================
 *
 * KURULUM ADIMLARI:
 * 1. https://script.google.com adresine gidin ve "Yeni Proje" oluşturun.
 * 2. Bu dosyanın tüm içeriğini Code.gs içine yapıştırın.
 * 3. Aşağıdaki DRIVE_FOLDER_ID sabitini kendi Google Drive klasörünüzün ID'si ile değiştirin.
 *    (Klasör URL'sindeki /folders/ sonrasındaki uzun karakter dizisi)
 * 4. Sağ üstten "Dağıt" (Deploy) -> "Yeni dağıtım" (New deployment) seçin:
 *    - Tür: Web uygulaması (Web app)
 *    - Yürütme kimliği (Execute as): Ben (Me)
 *    - Erişim yetkisi (Who has access): Herkes (Anyone)
 * 5. Gerekli Google Drive izinlerini onaylayın.
 * 6. Oluşan "Web uygulaması URL'si"ni kopyalayıp index.html içindeki
 *    APPS_SCRIPT_URL sabitine yapıştırın.
 * ============================================================================
 */

// >>>>>>> BURAYI DÜZENLEYİN: Google Drive Hedef Klasör ID'si <<<<<<<
const DRIVE_FOLDER_ID = '1qIACwhTpYA4DAuL9DJYA1t60tmjJDX_u';

// CORS için izin verilen alan adları
const ALLOWED_ORIGINS = [
  'https://hilal.sinankeskin.com.tr',
  'http://localhost:8080',
  'http://localhost:5500',
  'http://127.0.0.1:8080',
  'http://127.0.0.1:5500'
];

// Varsayılan üretim alan adı
const DEFAULT_ORIGIN = 'https://hilal.sinankeskin.com.tr';

/**
 * Sağlık kontrolü (Tarayıcıdan Web App URL'sini açarak testi doğrulayabilirsiniz)
 */
function doGet() {
  return jsonResponse({
    ok: true,
    service: 'Hilal & Sinan Davetiye — Google Drive Resumable Upload API',
    configured: Boolean(DRIVE_FOLDER_ID && DRIVE_FOLDER_ID.trim().length > 10)
  });
}

/**
 * İstemciden gelen dosya meta verileri ile Google Drive v3 Resumable Upload oturumu başlatır.
 * 50 MB Apps Script limitine takılmadan gigabayt boyutundaki videoların doğrudan Drive'a
 * aktarılabilmesi için tarayıcı/Service Worker'a `uploadUrl` (Location) döndürür.
 *
 * Not: Tarayıcıda CORS preflight (OPTIONS) tetiklenmemesi için istemci isteği
 * `Content-Type: text/plain;charset=utf-8` ile gönderir.
 */
function doPost(e) {
  try {
    if (!DRIVE_FOLDER_ID || DRIVE_FOLDER_ID.trim().length <= 10) {
      return jsonResponse({
        ok: false,
        error: 'DRIVE_FOLDER_ID geçersiz veya boş. Lütfen Code.gs dosyasını güncelleyin.'
      });
    }

    if (!e || !e.postData || !e.postData.contents) {
      return jsonResponse({
        ok: false,
        error: 'Boş istek gövdesi.'
      });
    }

    const payload = JSON.parse(e.postData.contents);
    const rawGuestName = String(payload.guestName || 'Misafir');
    const rawFileName = String(payload.fileName || 'medya.bin');
    const mimeType = sanitizeMimeType(String(payload.mimeType || 'application/octet-stream'));
    const fileSize = Number(payload.fileSize || 0);
    const requestOrigin = resolveAllowedOrigin(String(payload.origin || DEFAULT_ORIGIN));

    // DriveApp.getFolderById tek başına yalnızca salt-okunur (drive.readonly) izin ister.
    // Aşağıdaki erişilemeyen createFile çağrısı Apps Script statik analizörünün
    // tam yazma izni (https://www.googleapis.com/auth/drive) talep etmesini sağlar.
    const folder = DriveApp.getFolderById(DRIVE_FOLDER_ID);
    if (!folder) {
      return jsonResponse({
        ok: false,
        error: 'Hedef Google Drive klasörü bulunamadı.'
      });
    }
    if (false) {
      folder.createFile('', '');
    }

    const finalFileName = buildDriveFileName(rawGuestName, rawFileName);

    const metadata = {
      name: finalFileName,
      parents: [DRIVE_FOLDER_ID],
      mimeType: mimeType,
      description: 'Hilal & Sinan Nişan Albümü — Yükleyen: ' + rawGuestName.trim()
    };

    const headers = {
      Authorization: 'Bearer ' + ScriptApp.getOAuthToken(),
      'X-Upload-Content-Type': mimeType,
      Origin: requestOrigin
    };

    if (fileSize > 0 && isFinite(fileSize)) {
      headers['X-Upload-Content-Length'] = String(Math.floor(fileSize));
    }

    const initUrl = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true';

    const response = UrlFetchApp.fetch(initUrl, {
      method: 'post',
      contentType: 'application/json; charset=UTF-8',
      headers: headers,
      payload: JSON.stringify(metadata),
      muteHttpExceptions: true
    });

    const statusCode = response.getResponseCode();
    if (statusCode < 200 || statusCode >= 300) {
      return jsonResponse({
        ok: false,
        error: 'Google Drive oturumu başlatılamadı (HTTP ' + statusCode + ')',
        details: response.getContentText()
      });
    }

    const responseHeaders = response.getAllHeaders();
    const uploadUrl = responseHeaders['Location'] || responseHeaders['location'];

    if (!uploadUrl) {
      return jsonResponse({
        ok: false,
        error: 'Google Drive Location (uploadUrl) başlığı döndürmedi.'
      });
    }

    return jsonResponse({
      ok: true,
      uploadUrl: uploadUrl,
      fileName: finalFileName,
      origin: requestOrigin
    });
  } catch (err) {
    return jsonResponse({
      ok: false,
      error: err && err.message ? err.message : String(err)
    });
  }
}

/**
 * Dosya adını `MisafirAdi_YYYYMMDD_HHMMSS_OrijinalDosyaAdi` formatında oluşturur.
 */
function buildDriveFileName(guestName, originalFileName) {
  const timestamp = Utilities.formatDate(new Date(), 'Europe/Istanbul', 'yyyyMMdd_HHmmss');

  const safeGuest = (guestName || 'Misafir')
    .trim()
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\\/:*?"<>|]+/g, '')
    .replace(/\s+/g, '_')
    .slice(0, 40) || 'Misafir';

  const safeFile = (originalFileName || 'medya')
    .trim()
    .replace(/^.*[\\/]/, '')
    .replace(/[\\/:*?"<>|]+/g, '_')
    .replace(/\s+/g, '_')
    .slice(0, 120) || 'medya';

  return safeGuest + '_' + timestamp + '_' + safeFile;
}

/**
 * Gönderilen Origin başlığını izin verilen alan adlarına göre doğrular.
 */
function resolveAllowedOrigin(origin) {
  if (!origin) return DEFAULT_ORIGIN;
  const normalized = origin.trim().replace(/\/+$/, '');
  if (ALLOWED_ORIGINS.indexOf(normalized) !== -1) {
    return normalized;
  }
  return DEFAULT_ORIGIN;
}

/**
 * MIME tipini güvenli şekilde doğrular.
 */
function sanitizeMimeType(mime) {
  if (!mime || mime.indexOf('/') === -1) {
    return 'application/octet-stream';
  }
  return mime.split(';')[0].trim().slice(0, 100);
}

/**
 * Apps Script editöründe bu fonksiyonu 1 kez "Çalıştır" (Run) diyerek
 * Google Drive yazma (upload) iznini hızlıca onaylayabilirsiniz.
 */
function yetkiTesti() {
  const folder = DriveApp.getFolderById(DRIVE_FOLDER_ID);
  Logger.log('Hedef klasör hazır: ' + folder.getName());
  if (false) {
    folder.createFile('', '');
  }
}

/**
 * JSON yanıt yardımcısı
 */
function jsonResponse(data) {
  return ContentService
    .createTextOutput(JSON.stringify(data))
    .setMimeType(ContentService.MimeType.JSON);
}
