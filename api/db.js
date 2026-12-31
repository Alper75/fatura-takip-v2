import https from 'https';
import { fetch as crossFetch } from 'cross-fetch';
import { createClient } from '@libsql/client';
import 'dotenv/config';
import bcrypt from 'bcryptjs';

const url = process.env.TEST_SQLITE_URL || process.env.TURSO_URL;
const authToken = process.env.TEST_SQLITE_URL ? undefined : process.env.TURSO_AUTH_TOKEN;

// Turso AWS ALB boşta kalan (idle) TLS soketlerini ~60sn'de kapattığı için
// Node keep-alive havuzundaki soketleri 30sn'de temizleyerek "socket hang up" hatasını önler.
const tursoHttpsAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 10000,
  maxSockets: 32,
  maxFreeSockets: 6,
  timeout: 30000,
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isTransientNetworkError(err) {
  const msg = `${err?.message || ''} ${err?.cause?.message || ''} ${err?.code || ''}`.toLowerCase();
  return (
    msg.includes('socket hang up') ||
    msg.includes('econnreset') ||
    msg.includes('etimedout') ||
    msg.includes('epipe') ||
    msg.includes('eai_again') ||
    msg.includes('enotfound') ||
    msg.includes('econnrefused') ||
    msg.includes('socket disconnected') ||
    msg.includes('fetch failed') ||
    msg.includes('network timeout') ||
    msg.includes('und_err_socket')
  );
}

/**
 * @libsql/hrana-client için özel dayanıklı HTTP fetch katmanı:
 * - İstek gövdesini (POST /v2/pipeline) bellekte tamponlar.
 * - Boşta kalmış TLS soketi koparsa ("socket hang up" / ECONNRESET / 502-504)
 *   havuz dışı yepyeni bir TLS bağlantısıyla otomatik olarak yeniden dener.
 */
export async function resilientTursoFetch(input, init) {
  const isReqObj = input && typeof input === 'object' && typeof input.url === 'string';
  const targetUrl = isReqObj ? input.url : String(input);
  const method = (init?.method || (isReqObj ? input.method : 'GET') || 'GET').toUpperCase();

  const headersObj = {};
  const srcHeaders = init?.headers || (isReqObj ? input.headers : null);
  if (srcHeaders) {
    if (typeof srcHeaders.forEach === 'function') {
      srcHeaders.forEach((v, k) => {
        headersObj[k] = v;
      });
    } else if (typeof srcHeaders === 'object') {
      Object.assign(headersObj, srcHeaders);
    }
  }

  let bodyBuf = undefined;
  if (init?.body !== undefined && init?.body !== null) {
    bodyBuf = Buffer.isBuffer(init.body) || typeof init.body === 'string'
      ? init.body
      : Buffer.from(init.body);
  } else if (isReqObj && method !== 'GET' && method !== 'HEAD') {
    const ab = await input.arrayBuffer();
    if (ab && ab.byteLength > 0) {
      bodyBuf = Buffer.from(ab);
    }
  }

  const maxAttempts = 4;
  let lastError = null;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const useHttps = targetUrl.startsWith('https:');
    const isEphemeralAgent = useHttps && attempt > 0;
    const agent = useHttps
      ? (attempt === 0 ? tursoHttpsAgent : new https.Agent({ keepAlive: false, timeout: 30000 }))
      : undefined;

    try {
      const resp = await crossFetch(targetUrl, {
        method,
        headers: headersObj,
        body: bodyBuf,
        agent,
      });

      if ((resp.status === 502 || resp.status === 503 || resp.status === 504 || resp.status === 429) && attempt < maxAttempts - 1) {
        await resp.text().catch(() => {});
        await sleep(150 * Math.pow(2, attempt));
        continue;
      }
      return resp;
    } catch (err) {
      lastError = err;
      if (attempt < maxAttempts - 1 && isTransientNetworkError(err)) {
        const delayMs = 120 * Math.pow(2, attempt);
        console.warn(`[TursoDB] Geçici soket kopması yakalandı (${err.message}), temiz bağlantıyla yeniden deneniyor (${attempt + 1}/${maxAttempts - 1})...`);
        await sleep(delayMs);
        continue;
      }
      throw err;
    } finally {
      if (isEphemeralAgent && agent) {
        try { agent.destroy(); } catch {}
      }
    }
  }

  throw lastError;
}

function createResilientClient(dbUrl, token) {
  const raw = createClient({
    url: dbUrl,
    authToken: token,
    fetch: resilientTursoFetch,
  });

  const withRetry = async (fnName, args) => {
    const maxRetries = 3;
    for (let i = 0; i < maxRetries; i++) {
      try {
        return await raw[fnName](...args);
      } catch (err) {
        if (i < maxRetries - 1 && isTransientNetworkError(err)) {
          await sleep(150 * (i + 1));
          continue;
        }
        throw err;
      }
    }
  };

  return new Proxy(raw, {
    get(target, prop, receiver) {
      if (prop === 'execute' || prop === 'batch' || prop === 'executeMultiple') {
        return (...args) => withRetry(prop, args);
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });
}

export const client = url ? createResilientClient(url, authToken) : null;

export const SCHEMA_VERSION = '2026_12_31_demirbas_v1';

export async function initDb(options = { force: false }) {
  if (!client) {
    console.error('Cannot initialize database: client is null.');
    return;
  }

  try {
    await client.execute(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        version TEXT NOT NULL,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
    `);

    if (!options?.force) {
      const migRs = await client.execute('SELECT version FROM schema_migrations WHERE id = 1');
      if (migRs.rows[0]?.version === SCHEMA_VERSION) {
        return;
      }
    }

    console.log('Initializing Turso Database Schema...');
    // Şirketler (Companies)
    await client.execute(`
      CREATE TABLE IF NOT EXISTS companies (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        tax_no TEXT,
        address TEXT,
        email TEXT,
        company_type TEXT DEFAULT 'BİLANÇO',
        status TEXT DEFAULT 'active',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // Kullanıcılar (Users - RBAC)
    await client.execute(`
      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tc TEXT UNIQUE NOT NULL,
        password TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'personnel',
        must_change_password BOOLEAN DEFAULT 1,
        company_id INTEGER,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        name TEXT,
        email TEXT,
        permissions TEXT,
        status TEXT DEFAULT 'active',
        FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE SET NULL
      );
    `);

    // Temel Finans, Fatura, Cari, Banka ve İK Yan Tabloları (Sıfır kurulum uyumluluğu)
    await client.batch([
      `CREATE TABLE IF NOT EXISTS cariler (
        id TEXT PRIMARY KEY,
        tip TEXT NOT NULL,
        unvan TEXT NOT NULL,
        vkn_tckn TEXT,
        vergi_dairesi TEXT,
        adres TEXT,
        telefon TEXT,
        eposta TEXT,
        olusturma_tarihi TEXT NOT NULL,
        company_id INTEGER DEFAULT 1,
        muhasebe_kodu TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS cari_hareketler (
        id TEXT PRIMARY KEY,
        cari_id TEXT NOT NULL,
        tarih TEXT NOT NULL,
        islem_turu TEXT NOT NULL,
        tutar REAL NOT NULL,
        aciklama TEXT,
        bagli_fatura_id TEXT,
        banka_id TEXT,
        dekont_dosya TEXT,
        kategori_id TEXT,
        olusturma_tarihi TEXT NOT NULL,
        company_id INTEGER DEFAULT 1,
        muhasebe_kodu TEXT,
        doviz_turu TEXT,
        doviz_tutar REAL,
        doviz_kuru REAL,
        luca_transferred_at TEXT,
        islem_hash TEXT,
        FOREIGN KEY (cari_id) REFERENCES cariler(id) ON DELETE CASCADE
      )`,
      `CREATE TABLE IF NOT EXISTS satis_faturalari (
        id TEXT PRIMARY KEY,
        tc_vkn TEXT,
        ad TEXT,
        soyad TEXT,
        adres TEXT,
        kdv_orani REAL,
        alinan_ucret REAL,
        matrah REAL,
        kdv_tutari REAL,
        tevkifat_orani TEXT,
        tevkifat_tutari REAL,
        stopaj_orani TEXT,
        stopaj_tutari REAL,
        pdf_dosya TEXT,
        pdf_dosya_adi TEXT,
        fatura_tarihi TEXT,
        odeme_tarihi TEXT,
        odeme_durumu TEXT DEFAULT 'odenmedi',
        odeme_dekontu TEXT,
        odeme_dekontu_adi TEXT,
        cari_id TEXT,
        vade_tarihi TEXT,
        aciklama TEXT,
        olusturma_tarihi TEXT NOT NULL,
        company_id INTEGER DEFAULT 1,
        fatura_no TEXT,
        tevkifat_kodu TEXT,
        stopaj_kodu TEXT DEFAULT '022',
        muhasebe_kodu TEXT,
        urun_id TEXT,
        depo_id TEXT,
        gib_uuid TEXT,
        karsi_hesap_kodu TEXT,
        kdv1 REAL DEFAULT 0,
        kdv10 REAL DEFAULT 0,
        kdv20 REAL DEFAULT 0,
        oiv_tutari REAL DEFAULT 0,
        otv_tutari REAL DEFAULT 0,
        konaklama_vergisi REAL DEFAULT 0,
        vergi_detay_json TEXT,
        fatura_tipi TEXT DEFAULT 'SATIS',
        para_birimi TEXT DEFAULT 'TRY',
        doviz_kuru REAL DEFAULT 1,
        doviz_tutari REAL,
        odenen_tutar REAL DEFAULT 0,
        kalan_tutar REAL DEFAULT 0,
        luca_transferred_at TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS alis_faturalari (
        id TEXT PRIMARY KEY,
        fatura_no TEXT,
        fatura_tarihi TEXT,
        tedarikci_adi TEXT,
        tedarikci_vkn TEXT,
        mal_hizmet_adi TEXT,
        toplam_tutar REAL,
        kdv_orani REAL,
        kdv_tutari REAL,
        matrah REAL,
        tevkifat_orani TEXT,
        tevkifat_tutari REAL,
        stopaj_orani TEXT,
        stopaj_tutari REAL,
        pdf_dosya TEXT,
        pdf_dosya_adi TEXT,
        fatura_tarihi_raw TEXT,
        odeme_tarihi TEXT,
        odeme_durumu TEXT DEFAULT 'odenmedi',
        odeme_dekontu TEXT,
        odeme_dekontu_adi TEXT,
        cari_id TEXT,
        vade_tarihi TEXT,
        aciklama TEXT,
        olusturma_tarihi TEXT NOT NULL,
        company_id INTEGER DEFAULT 1,
        muhasebe_kodu TEXT,
        urun_id TEXT,
        depo_id TEXT,
        vehicle_plate TEXT,
        kdv1 REAL DEFAULT 0,
        kdv10 REAL DEFAULT 0,
        kdv20 REAL DEFAULT 0,
        karsi_hesap_kodu TEXT,
        oiv_tutari REAL DEFAULT 0,
        otv_tutari REAL DEFAULT 0,
        konaklama_vergisi REAL DEFAULT 0,
        vergi_detay_json TEXT,
        fatura_tipi TEXT DEFAULT 'SATIS',
        para_birimi TEXT DEFAULT 'TRY',
        doviz_kuru REAL DEFAULT 1,
        doviz_tutari REAL,
        gib_uuid TEXT,
        odenen_tutar REAL DEFAULT 0,
        kalan_tutar REAL DEFAULT 0,
        mahsup_satirlari TEXT,
        has_kkeg INTEGER DEFAULT 0,
        kdv_hesap_kodu TEXT,
        luca_transferred_at TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS cek_senetler (
        id TEXT PRIMARY KEY,
        tip TEXT NOT NULL,
        islem_tipi TEXT NOT NULL,
        cari_id TEXT,
        belge_no TEXT,
        tutar REAL,
        vade_tarihi TEXT,
        verilis_tarihi TEXT,
        durum TEXT DEFAULT 'bekliyor',
        aciklama TEXT,
        company_id INTEGER DEFAULT 1
      )`,
      `CREATE TABLE IF NOT EXISTS banka_hesaplari (
        id TEXT PRIMARY KEY,
        hesap_adi TEXT NOT NULL,
        banka_adi TEXT NOT NULL,
        iban TEXT,
        hesap_no TEXT,
        kart_no TEXT,
        doviz_turu TEXT DEFAULT 'TRY',
        guncel_bakiye REAL DEFAULT 0,
        company_id INTEGER DEFAULT 1,
        muhasebe_kodu TEXT,
        acilis_bakiyesi REAL DEFAULT 0
      )`,
      `CREATE TABLE IF NOT EXISTS masraf_kurallari (
        id TEXT PRIMARY KEY,
        anahtar_kelime TEXT NOT NULL,
        islem_turu TEXT NOT NULL,
        aciklama TEXT,
        company_id INTEGER DEFAULT 1 REFERENCES companies(id),
        kategori_id TEXT,
        muhasebe_kodu TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS kesilecek_faturalar (
        id TEXT PRIMARY KEY,
        ad TEXT NOT NULL,
        soyad TEXT,
        vkn_tckn TEXT,
        vergi_dairesi TEXT,
        adres TEXT,
        il TEXT,
        ilce TEXT,
        tutar REAL,
        kdv_dahil INTEGER DEFAULT 1,
        kdv_orani REAL,
        fatura_tarihi TEXT,
        aciklama TEXT,
        olusturma_tarihi TEXT NOT NULL,
        durum TEXT DEFAULT 'bekliyor',
        cari_id TEXT,
        company_id INTEGER DEFAULT 1,
        gib_uuid TEXT,
        fatura_no TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS gider_kategorileri (
        id TEXT PRIMARY KEY,
        ad TEXT NOT NULL,
        company_id INTEGER DEFAULT 1,
        muhasebe_kodu TEXT,
        tip TEXT DEFAULT 'GIDER'
      )`,
      `CREATE TABLE IF NOT EXISTS stok_sayimlar (
        id TEXT PRIMARY KEY,
        depo_id TEXT NOT NULL,
        tarih TEXT NOT NULL,
        durum TEXT DEFAULT 'TASLAK',
        aciklama TEXT,
        onaylayan_kullanici TEXT,
        onay_tarihi TEXT,
        company_id INTEGER DEFAULT 1
      )`,
      `CREATE TABLE IF NOT EXISTS stok_sayim_kalemler (
        id TEXT PRIMARY KEY,
        sayim_id TEXT NOT NULL,
        urun_id TEXT NOT NULL,
        sistem_miktari REAL DEFAULT 0,
        sayim_miktari REAL DEFAULT 0,
        company_id INTEGER DEFAULT 1,
        FOREIGN KEY (sayim_id) REFERENCES stok_sayimlar(id) ON DELETE CASCADE
      )`,
      `CREATE TABLE IF NOT EXISTS documents (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        personnel_id INTEGER NOT NULL,
        type TEXT NOT NULL,
        file_name TEXT NOT NULL,
        file_path TEXT NOT NULL,
        upload_date DATETIME DEFAULT CURRENT_TIMESTAMP,
        company_id INTEGER DEFAULT 1 REFERENCES companies(id),
        FOREIGN KEY (personnel_id) REFERENCES personnel(id) ON DELETE CASCADE
      )`,
      `CREATE TABLE IF NOT EXISTS assets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        personnel_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        serial_number TEXT,
        given_date DATE,
        return_date DATE,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        company_id INTEGER DEFAULT 1 REFERENCES companies(id),
        FOREIGN KEY (personnel_id) REFERENCES personnel(id) ON DELETE CASCADE
      )`,
      `CREATE TABLE IF NOT EXISTS trainings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        personnel_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        date DATE,
        expiry_date DATE,
        certificate_path TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        company_id INTEGER DEFAULT 1 REFERENCES companies(id),
        FOREIGN KEY (personnel_id) REFERENCES personnel(id) ON DELETE CASCADE
      )`,
      `CREATE TABLE IF NOT EXISTS payroll (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        personnel_id INTEGER NOT NULL,
        month INTEGER NOT NULL,
        year INTEGER NOT NULL,
        base_salary REAL,
        bonuses REAL DEFAULT 0,
        deductions REAL DEFAULT 0,
        net_salary REAL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        company_id INTEGER DEFAULT 1 REFERENCES companies(id),
        UNIQUE(personnel_id, month, year),
        FOREIGN KEY (personnel_id) REFERENCES personnel(id) ON DELETE CASCADE
      )`
    ], "write");
    await client.execute(`CREATE TABLE IF NOT EXISTS gib_credentials (id INTEGER PRIMARY KEY AUTOINCREMENT, company_id INTEGER UNIQUE NOT NULL, username TEXT NOT NULL, password TEXT NOT NULL, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE);`);
    await client.execute(`CREATE TABLE IF NOT EXISTS personnel (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER UNIQUE, company_id INTEGER NOT NULL, first_name TEXT NOT NULL, last_name TEXT NOT NULL, email TEXT, phone TEXT, position TEXT, department TEXT, salary REAL, annual_leave_days INTEGER DEFAULT 14, status TEXT DEFAULT 'Active', start_date DATE, end_date DATE, puantaj_menu_active BOOLEAN DEFAULT 0, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL, FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE);`);
    await client.execute(`CREATE TABLE IF NOT EXISTS leaves (id INTEGER PRIMARY KEY AUTOINCREMENT, personnel_id INTEGER NOT NULL, company_id INTEGER NOT NULL, type TEXT NOT NULL, start_date DATE NOT NULL, end_date DATE NOT NULL, status TEXT DEFAULT 'PENDING', description TEXT, document_path TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, FOREIGN KEY (personnel_id) REFERENCES personnel(id) ON DELETE CASCADE, FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE);`);
    await client.execute(`CREATE TABLE IF NOT EXISTS pointage (id INTEGER PRIMARY KEY AUTOINCREMENT, personnel_id INTEGER NOT NULL, company_id INTEGER NOT NULL, date DATE NOT NULL, status TEXT NOT NULL, overtime_hours REAL DEFAULT 0, is_locked BOOLEAN DEFAULT 0, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, UNIQUE(personnel_id, date), FOREIGN KEY (personnel_id) REFERENCES personnel(id) ON DELETE CASCADE, FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE);`);
    await client.execute(`CREATE TABLE IF NOT EXISTS requests (id INTEGER PRIMARY KEY AUTOINCREMENT, personnel_id INTEGER NOT NULL, company_id INTEGER NOT NULL, type TEXT NOT NULL, amount REAL NOT NULL, date DATE NOT NULL, status TEXT DEFAULT 'PENDING', description TEXT, receipt_path TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, FOREIGN KEY (personnel_id) REFERENCES personnel(id) ON DELETE CASCADE, FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE);`);
    await client.execute(`CREATE TABLE IF NOT EXISTS announcements (id INTEGER PRIMARY KEY AUTOINCREMENT, company_id INTEGER NOT NULL, title TEXT NOT NULL, content TEXT NOT NULL, type TEXT DEFAULT 'General', created_at DATETIME DEFAULT CURRENT_TIMESTAMP, FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE);`);
    await client.execute(`CREATE TABLE IF NOT EXISTS luca_hesap_plani (id INTEGER PRIMARY KEY AUTOINCREMENT, company_id INTEGER NOT NULL, kod TEXT NOT NULL, ad TEXT NOT NULL, tur TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE, UNIQUE(company_id, kod));`);

    // Teklifler (Quotations)
    await client.execute(`
      CREATE TABLE IF NOT EXISTS teklifler (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        teklif_no TEXT NOT NULL,
        tarih DATE NOT NULL,
        vade_tarihi DATE,
        cari_id INTEGER,
        musteri_adi TEXT,
        musteri_vkn TEXT,
        musteri_vergi_dairesi TEXT,
        musteri_adres TEXT,
        musteri_eposta TEXT,
        musteri_telefon TEXT,
        toplam_tutar REAL DEFAULT 0,
        durum TEXT DEFAULT 'Bekliyor',
        notlar TEXT,
        onay_token TEXT UNIQUE,
        company_id INTEGER NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (cari_id) REFERENCES cariler(id) ON DELETE SET NULL,
        FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE
      );
    `);

    // Teklif Kalemleri (Quotation Items)
    await client.execute(`
      CREATE TABLE IF NOT EXISTS teklif_kalemleri (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        teklif_id INTEGER NOT NULL,
        urun_id INTEGER,
        urun_adi TEXT NOT NULL,
        miktar REAL DEFAULT 1,
        birim TEXT DEFAULT 'Adet',
        birim_fiyat REAL DEFAULT 0,
        iskonto_orani REAL DEFAULT 0,
        iskonto_tutari REAL DEFAULT 0,
        kdv_orani INTEGER DEFAULT 20,
        toplam_tutar REAL DEFAULT 0,
        FOREIGN KEY (teklif_id) REFERENCES teklifler(id) ON DELETE CASCADE
      );
    `);

    // Siparişler (Orders)
    await client.execute(`
      CREATE TABLE IF NOT EXISTS siparisler (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        siparis_no TEXT NOT NULL,
        teklif_id INTEGER,
        tarih DATE NOT NULL,
        cari_id INTEGER,
        musteri_adi TEXT,
        toplam_tutar REAL DEFAULT 0,
        durum TEXT DEFAULT 'Bekliyor',
        company_id INTEGER NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (teklif_id) REFERENCES teklifler(id) ON DELETE SET NULL,
        FOREIGN KEY (cari_id) REFERENCES cariler(id) ON DELETE SET NULL,
        FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE
      );
    `);

    // Sipariş Kalemleri (Order Items)
    await client.execute(`
      CREATE TABLE IF NOT EXISTS siparis_kalemleri (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        siparis_id INTEGER NOT NULL,
        urun_id INTEGER,
        urun_adi TEXT NOT NULL,
        miktar REAL DEFAULT 1,
        birim TEXT DEFAULT 'Adet',
        birim_fiyat REAL DEFAULT 0,
        iskonto_orani REAL DEFAULT 0,
        iskonto_tutari REAL DEFAULT 0,
        kdv_orani INTEGER DEFAULT 20,
        toplam_tutar REAL DEFAULT 0,
        FOREIGN KEY (siparis_id) REFERENCES siparisler(id) ON DELETE CASCADE
      );
    `);

    // --- STOK MODÜLÜ TABLOLARI ---

    // Şirket Dosya Klasörleri
    await client.execute(`
      CREATE TABLE IF NOT EXISTS company_folders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        company_id INTEGER NOT NULL,
        parent_id INTEGER,
        name TEXT NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE,
        FOREIGN KEY (parent_id) REFERENCES company_folders(id) ON DELETE CASCADE
      );
    `);

    // Şirket Dosyaları
    await client.execute(`
      CREATE TABLE IF NOT EXISTS company_files (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        company_id INTEGER NOT NULL,
        folder_id INTEGER,
        name TEXT NOT NULL,
        size INTEGER,
        type TEXT,
        file_data TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE,
        FOREIGN KEY (folder_id) REFERENCES company_folders(id) ON DELETE CASCADE
      );
    `);

    // Firma Ayarları
    await client.execute(`
      CREATE TABLE IF NOT EXISTS company_settings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        company_id INTEGER NOT NULL,
        setting_key TEXT NOT NULL,
        setting_value TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(company_id, setting_key),
        FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE
      );
    `);

    // Şirket Araçları (Binek/Ticari)
    await client.execute(`
      CREATE TABLE IF NOT EXISTS company_vehicles (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        company_id INTEGER NOT NULL,
        plate TEXT NOT NULL,
        type TEXT CHECK(type IN ('passenger', 'commercial')) NOT NULL DEFAULT 'passenger',
        brand_model TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE
      );
    `);

    // Stok Kategorileri
    await client.execute(`
      CREATE TABLE IF NOT EXISTS stok_kategoriler (
        id TEXT PRIMARY KEY,
        ad TEXT NOT NULL,
        company_id INTEGER NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE
      );
    `);

    // Stok Ürünler
    await client.execute(`
      CREATE TABLE IF NOT EXISTS stok_urunler (
        id TEXT PRIMARY KEY,
        stok_kodu TEXT NOT NULL,
        barkod TEXT,
        urun_adi TEXT NOT NULL,
        kategori_id TEXT,
        ana_birim TEXT DEFAULT 'Adet',
        minimum_stok REAL DEFAULT 0,
        maksimum_stok REAL,
        lot_takibi BOOLEAN DEFAULT 0,
        son_kullanma_tarihli BOOLEAN DEFAULT 0,
        aktif BOOLEAN DEFAULT 1,
        birim_fiyat REAL DEFAULT 0,
        aciklama TEXT,
        company_id INTEGER NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (kategori_id) REFERENCES stok_kategoriler(id) ON DELETE SET NULL,
        FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE
      );
    `);

    // Stok Depolar
    await client.execute(`
      CREATE TABLE IF NOT EXISTS stok_depolar (
        id TEXT PRIMARY KEY,
        kod TEXT NOT NULL,
        ad TEXT NOT NULL,
        varsayilan BOOLEAN DEFAULT 0,
        aktif BOOLEAN DEFAULT 1,
        adres TEXT,
        company_id INTEGER NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE
      );
    `);

    // Stok Hareketler
    await client.execute(`
      CREATE TABLE IF NOT EXISTS stok_hareketler (
        id TEXT PRIMARY KEY,
        urun_id TEXT NOT NULL,
        depo_id TEXT NOT NULL,
        tip TEXT NOT NULL, -- GIRIS, CIKIS, TRANSFER_GIRIS, TRANSFER_CIKIS, SAYIM_GIRIS, SAYIM_CIKIS
        miktar REAL NOT NULL,
        birim_fiyat REAL DEFAULT 0,
        tutar REAL DEFAULT 0,
        tarih DATETIME NOT NULL,
        aciklama TEXT,
        referans_no TEXT,
        lot_no TEXT,
        son_kullanma_tarihi DATETIME,
        bagli_fatura_id TEXT,
        iptal BOOLEAN DEFAULT 0,
        company_id INTEGER NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (urun_id) REFERENCES stok_urunler(id) ON DELETE CASCADE,
        FOREIGN KEY (depo_id) REFERENCES stok_depolar(id) ON DELETE CASCADE,
        FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE
      );
    `);

    // Mutabakatlar
    await client.execute(`
      CREATE TABLE IF NOT EXISTS mutabakatlar (
        id TEXT PRIMARY KEY,
        company_id INTEGER NOT NULL,
        cari_id TEXT,
        donem TEXT NOT NULL,
        tip TEXT NOT NULL,
        borc REAL DEFAULT 0,
        alacak REAL DEFAULT 0,
        bakiye REAL DEFAULT 0,
        durum TEXT DEFAULT 'Bekliyor',
        token TEXT UNIQUE NOT NULL,
        gonderim_tarihi DATETIME DEFAULT CURRENT_TIMESTAMP,
        yanit_tarihi DATETIME,
        aciklama TEXT,
        kullanici_muavin_path TEXT,
        karsi_muavin_path TEXT,
        ai_analiz_sonucu TEXT,
        olusturma_tarihi DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE
      );
    `);

    // Yapay Zeka Kuralları (Akıllı Öğrenme)
    await client.execute(`
      CREATE TABLE IF NOT EXISTS yapay_zeka_kurallari (
        id TEXT PRIMARY KEY,
        company_id INTEGER NOT NULL,
        kural_tipi TEXT NOT NULL, -- 'fatura' veya 'banka'
        kural_adi TEXT,
        anahtar_kelime TEXT NOT NULL,
        muhasebe_kodu TEXT NOT NULL,
        olusturma_tarihi DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE
      );
    `);

    // Column sync
    const tablesToUpdate = [
      'cariler', 'cari_hareketler', 'satis_faturalari', 'alis_faturalari',
      'cek_senetler', 'banka_hesaplari', 'masraf_kurallari', 'kesilecek_faturalar',
      'gider_kategorileri', 'stok_kategoriler', 'stok_urunler', 'stok_depolar', 'stok_hareketler'
    ];
    for (const table of tablesToUpdate) {
      try {
        const info = await client.execute(`PRAGMA table_info(${table})`);
        if (!info.rows.some(col => col.name === 'company_id')) {
          await client.execute(`ALTER TABLE ${table} ADD COLUMN company_id INTEGER DEFAULT 1`);
        }
        if (table === 'cariler' && !info.rows.some(col => col.name === 'muhasebe_kodu')) {
          await client.execute(`ALTER TABLE cariler ADD COLUMN muhasebe_kodu TEXT`);
        }
        if (table === 'cari_hareketler') {
          if (!info.rows.some(col => col.name === 'muhasebe_kodu')) {
            await client.execute(`ALTER TABLE cari_hareketler ADD COLUMN muhasebe_kodu TEXT`);
          }
          if (!info.rows.some(col => col.name === 'doviz_turu')) {
            await client.execute(`ALTER TABLE cari_hareketler ADD COLUMN doviz_turu TEXT`);
          }
          if (!info.rows.some(col => col.name === 'doviz_tutar')) {
            await client.execute(`ALTER TABLE cari_hareketler ADD COLUMN doviz_tutar REAL`);
          }
          if (!info.rows.some(col => col.name === 'doviz_kuru')) {
            await client.execute(`ALTER TABLE cari_hareketler ADD COLUMN doviz_kuru REAL`);
          }
        }
        if (table === 'gider_kategorileri') {
          if (!info.rows.some(col => col.name === 'muhasebe_kodu')) {
            await client.execute(`ALTER TABLE gider_kategorileri ADD COLUMN muhasebe_kodu TEXT`);
          }
          if (!info.rows.some(col => col.name === 'tip')) {
            await client.execute(`ALTER TABLE gider_kategorileri ADD COLUMN tip TEXT DEFAULT 'GIDER'`);
          }
        }
        if (table === 'banka_hesaplari') {
          if (!info.rows.some(col => col.name === 'muhasebe_kodu')) {
            await client.execute(`ALTER TABLE banka_hesaplari ADD COLUMN muhasebe_kodu TEXT`);
          }
          if (!info.rows.some(col => col.name === 'acilis_bakiyesi')) {
            await client.execute(`ALTER TABLE banka_hesaplari ADD COLUMN acilis_bakiyesi REAL DEFAULT 0`);
          }
        }
        if (table === 'masraf_kurallari') {
          if (!info.rows.some(col => col.name === 'kategori_id')) {
            await client.execute(`ALTER TABLE masraf_kurallari ADD COLUMN kategori_id TEXT`);
          }
          if (!info.rows.some(col => col.name === 'muhasebe_kodu')) {
            await client.execute(`ALTER TABLE masraf_kurallari ADD COLUMN muhasebe_kodu TEXT`);
          }
        }
        // Stok Hareketleri / Ürünler / Depolar Ek Sütunlar
        if (table === 'stok_hareketler' || table === 'stok_urunler' || table === 'stok_depolar') {
          if (!info.rows.some(col => col.name === 'created_at')) {
            await client.execute(`ALTER TABLE ${table} ADD COLUMN created_at TEXT`);
          }
        }
        if (table === 'stok_hareketler') {
          if (!info.rows.some(col => col.name === 'lot_no')) {
            await client.execute(`ALTER TABLE stok_hareketler ADD COLUMN lot_no TEXT`);
          }
          if (!info.rows.some(col => col.name === 'son_kullanma_tarihi')) {
            await client.execute(`ALTER TABLE stok_hareketler ADD COLUMN son_kullanma_tarihi DATETIME`);
          }
        }
        if (table === 'kesilecek_faturalar') {
          if (!info.rows.some(col => col.name === 'gib_uuid')) {
            await client.execute(`ALTER TABLE kesilecek_faturalar ADD COLUMN gib_uuid TEXT`);
          }
          if (!info.rows.some(col => col.name === 'fatura_no')) {
            await client.execute(`ALTER TABLE kesilecek_faturalar ADD COLUMN fatura_no TEXT`);
          }
        }
        if (table === 'satis_faturalari') {
          if (!info.rows.some(col => col.name === 'gib_uuid')) {
            await client.execute(`ALTER TABLE satis_faturalari ADD COLUMN gib_uuid TEXT`);
          }
        }
        if (table === 'alis_faturalari') {
          if (!info.rows.some(col => col.name === 'gib_uuid')) {
            await client.execute(`ALTER TABLE alis_faturalari ADD COLUMN gib_uuid TEXT`);
          }
          if (!info.rows.some(col => col.name === 'mahsup_satirlari')) {
            await client.execute(`ALTER TABLE alis_faturalari ADD COLUMN mahsup_satirlari TEXT`);
          }
          if (!info.rows.some(col => col.name === 'has_kkeg')) {
            await client.execute(`ALTER TABLE alis_faturalari ADD COLUMN has_kkeg INTEGER DEFAULT 0`);
          }
          if (!info.rows.some(col => col.name === 'kdv_hesap_kodu')) {
            await client.execute(`ALTER TABLE alis_faturalari ADD COLUMN kdv_hesap_kodu TEXT`);
          }
        }
      } catch (e) { }
    }

    // Teklif & Sipariş Kalemleri İskonto columns
    try {
      let ti = await client.execute('PRAGMA table_info(teklif_kalemleri)');
      if (!ti.rows.some(c => c.name === 'iskonto_orani')) {
        await client.execute('ALTER TABLE teklif_kalemleri ADD COLUMN iskonto_orani REAL DEFAULT 0');
        await client.execute('ALTER TABLE teklif_kalemleri ADD COLUMN iskonto_tutari REAL DEFAULT 0');
      }
      let si = await client.execute('PRAGMA table_info(siparis_kalemleri)');
      if (!si.rows.some(c => c.name === 'iskonto_orani')) {
        await client.execute('ALTER TABLE siparis_kalemleri ADD COLUMN iskonto_orani REAL DEFAULT 0');
        await client.execute('ALTER TABLE siparis_kalemleri ADD COLUMN iskonto_tutari REAL DEFAULT 0');
      }
    } catch (e) { console.error('Error syncing iskonto columns', e) }


    // Companies table sync (for new column company_type)
    const compInfo = await client.execute(`PRAGMA table_info(companies)`);
    if (!compInfo.rows.some(col => col.name === 'company_type')) {
      await client.execute(`ALTER TABLE companies ADD COLUMN company_type TEXT DEFAULT 'BİLANÇO'`);
    }

    // Satis_faturalari sync for fatura_no, tevkifat_kodu, stopaj_kodu
    try {
      const sfInfo = await client.execute(`PRAGMA table_info(satis_faturalari)`);
      if (!sfInfo.rows.some(col => col.name === 'fatura_no')) {
        await client.execute(`ALTER TABLE satis_faturalari ADD COLUMN fatura_no TEXT`);
      }
      if (!sfInfo.rows.some(col => col.name === 'tevkifat_kodu')) {
        await client.execute(`ALTER TABLE satis_faturalari ADD COLUMN tevkifat_kodu TEXT`);
      }
      if (!sfInfo.rows.some(col => col.name === 'stopaj_kodu')) {
        await client.execute(`ALTER TABLE satis_faturalari ADD COLUMN stopaj_kodu TEXT`);
      }
      if (!sfInfo.rows.some(col => col.name === 'muhasebe_kodu')) {
        await client.execute(`ALTER TABLE satis_faturalari ADD COLUMN muhasebe_kodu TEXT`);
      }
      if (!sfInfo.rows.some(col => col.name === 'karsi_hesap_kodu')) {
        await client.execute(`ALTER TABLE satis_faturalari ADD COLUMN karsi_hesap_kodu TEXT`);
      }
      if (!sfInfo.rows.some(col => col.name === 'oiv_tutari')) {
        await client.execute(`ALTER TABLE satis_faturalari ADD COLUMN oiv_tutari REAL DEFAULT 0`);
      }
    } catch (e) { }

    // Alis_faturalari sync for muhasebe_kodu
    try {
      const afInfo = await client.execute(`PRAGMA table_info(alis_faturalari)`);
      if (!afInfo.rows.some(col => col.name === 'muhasebe_kodu')) {
        await client.execute(`ALTER TABLE alis_faturalari ADD COLUMN muhasebe_kodu TEXT`);
      }
      if (!afInfo.rows.some(col => col.name === 'urun_id')) {
        await client.execute(`ALTER TABLE alis_faturalari ADD COLUMN urun_id TEXT`);
      }
      if (!afInfo.rows.some(col => col.name === 'depo_id')) {
        await client.execute(`ALTER TABLE alis_faturalari ADD COLUMN depo_id TEXT`);
      }
      if (!afInfo.rows.some(col => col.name === 'vehicle_plate')) {
        await client.execute(`ALTER TABLE alis_faturalari ADD COLUMN vehicle_plate TEXT`);
      }
      if (!afInfo.rows.some(col => col.name === 'kdv1')) {
        await client.execute(`ALTER TABLE alis_faturalari ADD COLUMN kdv1 REAL DEFAULT 0`);
      }
      if (!afInfo.rows.some(col => col.name === 'kdv10')) {
        await client.execute(`ALTER TABLE alis_faturalari ADD COLUMN kdv10 REAL DEFAULT 0`);
      }
      if (!afInfo.rows.some(col => col.name === 'kdv20')) {
        await client.execute(`ALTER TABLE alis_faturalari ADD COLUMN kdv20 REAL DEFAULT 0`);
      }
      if (!afInfo.rows.some(col => col.name === 'oiv_tutari')) {
        await client.execute(`ALTER TABLE alis_faturalari ADD COLUMN oiv_tutari REAL DEFAULT 0`);
      }
      if (!afInfo.rows.some(col => col.name === 'karsi_hesap_kodu')) {
        await client.execute(`ALTER TABLE alis_faturalari ADD COLUMN karsi_hesap_kodu TEXT`);
      }
    } catch (e) { }

    // GİB vergi kırılımı (oiv_tutari = KDV dışı tüm ek vergiler toplamı olarak KALIR;
    // otv_tutari = maliyete eklenen ÖTV/BTV/TRT..., konaklama_vergisi = KKEG olmayan Konaklama/Damga/BSMV,
    // vergi_detay_json = XML'deki tüm KDV dışı TaxSubtotal satırları)
    for (const tbl of ['alis_faturalari', 'satis_faturalari']) {
      try {
        const info = await client.execute(`PRAGMA table_info(${tbl})`);
        const has = (c) => info.rows.some((col) => col.name === c);
        if (!has('otv_tutari')) await client.execute(`ALTER TABLE ${tbl} ADD COLUMN otv_tutari REAL DEFAULT 0`);
        if (!has('konaklama_vergisi')) await client.execute(`ALTER TABLE ${tbl} ADD COLUMN konaklama_vergisi REAL DEFAULT 0`);
        if (!has('vergi_detay_json')) await client.execute(`ALTER TABLE ${tbl} ADD COLUMN vergi_detay_json TEXT`);
        if (!has('fatura_tipi')) await client.execute(`ALTER TABLE ${tbl} ADD COLUMN fatura_tipi TEXT DEFAULT 'SATIS'`);
        if (!has('para_birimi')) await client.execute(`ALTER TABLE ${tbl} ADD COLUMN para_birimi TEXT DEFAULT 'TRY'`);
        if (!has('doviz_kuru')) await client.execute(`ALTER TABLE ${tbl} ADD COLUMN doviz_kuru REAL DEFAULT 1`);
        if (!has('doviz_tutari')) await client.execute(`ALTER TABLE ${tbl} ADD COLUMN doviz_tutari REAL`);
        if (tbl === 'satis_faturalari') {
          if (!has('kdv1')) await client.execute(`ALTER TABLE satis_faturalari ADD COLUMN kdv1 REAL DEFAULT 0`);
          if (!has('kdv10')) await client.execute(`ALTER TABLE satis_faturalari ADD COLUMN kdv10 REAL DEFAULT 0`);
          if (!has('kdv20')) await client.execute(`ALTER TABLE satis_faturalari ADD COLUMN kdv20 REAL DEFAULT 0`);
        }
      } catch (e) {
        console.warn(`[db] ${tbl} vergi kırılım kolonları eklenemedi:`, e.message);
      }
    }

    // Mutabakatlar - store file as base64 in DB to survive server restarts
    try {
      const mutInfo = await client.execute(`PRAGMA table_info(mutabakatlar)`);
      if (!mutInfo.rows.some(col => col.name === 'karsi_muavin_data')) {
        await client.execute(`ALTER TABLE mutabakatlar ADD COLUMN karsi_muavin_data TEXT`);
      }
      if (!mutInfo.rows.some(col => col.name === 'karsi_muavin_filename')) {
        await client.execute(`ALTER TABLE mutabakatlar ADD COLUMN karsi_muavin_filename TEXT`);
      }
      if (!mutInfo.rows.some(col => col.name === 'kullanici_muavin_data')) {
        await client.execute(`ALTER TABLE mutabakatlar ADD COLUMN kullanici_muavin_data TEXT`);
      }
    } catch (e) { console.error('mutabakatlar column sync error:', e); }

    // Satis_faturalari sync for urun_id, depo_id
    try {
      const sfInfo2 = await client.execute(`PRAGMA table_info(satis_faturalari)`);
      if (!sfInfo2.rows.some(col => col.name === 'urun_id')) {
        await client.execute(`ALTER TABLE satis_faturalari ADD COLUMN urun_id TEXT`);
      }
      if (!sfInfo2.rows.some(col => col.name === 'depo_id')) {
        await client.execute(`ALTER TABLE satis_faturalari ADD COLUMN depo_id TEXT`);
      }
    } catch (e) { }

    // Default User & Company logic
    const compCheck = await client.execute('SELECT COUNT(*) as count FROM companies');
    if (Number(compCheck.rows[0].count) === 0) {
      await client.execute("INSERT INTO companies (id, name, status) VALUES (1, 'Varsayılan Şirket', 'active')");
    }

    const superAdminCheck = await client.execute({ sql: 'SELECT COUNT(*) as count FROM users WHERE role = ?', args: ['super_admin'] });
    if (Number(superAdminCheck.rows[0].count) === 0) {
      const superPassword = bcrypt.hashSync('123456', 10);
      await client.execute({ sql: "INSERT INTO users (tc, password, role, must_change_password) VALUES ('superadmin', ?, 'super_admin', 0)", args: [superPassword] });
      console.log('Default superadmin user created.');
    }

    // Fatura Parçalı Tahsilat / Ödeme Tablosu
    await client.execute(`
      CREATE TABLE IF NOT EXISTS fatura_tahsilatlar (
        id TEXT PRIMARY KEY,
        company_id INTEGER NOT NULL,
        fatura_id TEXT NOT NULL,
        fatura_tipi TEXT NOT NULL,
        tarih DATE NOT NULL,
        tutar REAL NOT NULL,
        banka_id TEXT,
        aciklama TEXT,
        dekont_dosya TEXT,
        dekont_dosya_adi TEXT,
        cari_hareket_id TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE
      );
    `);

    // Otomatik Fatura Tarama & Senkronizasyon Logları
    await client.execute(`
      CREATE TABLE IF NOT EXISTS auto_sync_logs (
        id TEXT PRIMARY KEY,
        company_id INTEGER NOT NULL,
        provider TEXT NOT NULL,
        run_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        status TEXT NOT NULL,
        new_count INTEGER DEFAULT 0,
        details TEXT,
        FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE
      );
    `);

    // Kritik Stok Seviyesi Uyarıları
    await client.execute(`
      CREATE TABLE IF NOT EXISTS stok_uyarilar (
        id TEXT PRIMARY KEY,
        company_id INTEGER NOT NULL,
        urun_id TEXT NOT NULL,
        mevcut_stok REAL NOT NULL,
        minimum_stok REAL NOT NULL,
        tetikleyen_fatura_no TEXT,
        olusturma_tarihi DATETIME DEFAULT CURRENT_TIMESTAMP,
        okundu BOOLEAN DEFAULT 0,
        FOREIGN KEY (urun_id) REFERENCES stok_urunler(id) ON DELETE CASCADE,
        FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE
      );
    `);

    // Satis_faturalari ve Alis_faturalari için odenen_tutar ve kalan_tutar kolonları
    try {
      const sfCols = await client.execute(`PRAGMA table_info(satis_faturalari)`);
      if (!sfCols.rows.some(col => col.name === 'odenen_tutar')) {
        await client.execute(`ALTER TABLE satis_faturalari ADD COLUMN odenen_tutar REAL DEFAULT 0`);
      }
      if (!sfCols.rows.some(col => col.name === 'kalan_tutar')) {
        await client.execute(`ALTER TABLE satis_faturalari ADD COLUMN kalan_tutar REAL DEFAULT 0`);
      }
      if (!sfCols.rows.some(col => col.name === 'luca_transferred_at')) {
        await client.execute(`ALTER TABLE satis_faturalari ADD COLUMN luca_transferred_at TEXT`);
      }

      const afCols = await client.execute(`PRAGMA table_info(alis_faturalari)`);
      if (!afCols.rows.some(col => col.name === 'odenen_tutar')) {
        await client.execute(`ALTER TABLE alis_faturalari ADD COLUMN odenen_tutar REAL DEFAULT 0`);
      }
      if (!afCols.rows.some(col => col.name === 'kalan_tutar')) {
        await client.execute(`ALTER TABLE alis_faturalari ADD COLUMN kalan_tutar REAL DEFAULT 0`);
      }
      if (!afCols.rows.some(col => col.name === 'luca_transferred_at')) {
        await client.execute(`ALTER TABLE alis_faturalari ADD COLUMN luca_transferred_at TEXT`);
      }

      const chCols = await client.execute(`PRAGMA table_info(cari_hareketler)`);
      if (!chCols.rows.some(col => col.name === 'luca_transferred_at')) {
        await client.execute(`ALTER TABLE cari_hareketler ADD COLUMN luca_transferred_at TEXT`);
      }
      if (!chCols.rows.some(col => col.name === 'islem_hash')) {
        await client.execute(`ALTER TABLE cari_hareketler ADD COLUMN islem_hash TEXT`);
      }

      const sayimCols = await client.execute(`PRAGMA table_info(stok_sayimlar)`);
      if (!sayimCols.rows.some(col => col.name === 'onay_tarihi')) {
        await client.execute(`ALTER TABLE stok_sayimlar ADD COLUMN onay_tarihi TEXT`);
      }
    } catch (e) {
      console.warn('Fatura tahsilat kolonları senkronize edilirken uyarı:', e.message);
    }

    // RBAC: Users tablosu kolonları ve rol kısıtlaması güncellemesi
    try {
      const uCols = await client.execute(`PRAGMA table_info(users)`);
      const colNames = uCols.rows.map(c => c.name);
      if (!colNames.includes('name')) {
        await client.execute(`ALTER TABLE users ADD COLUMN name TEXT`);
      }
      if (!colNames.includes('email')) {
        await client.execute(`ALTER TABLE users ADD COLUMN email TEXT`);
      }
      if (!colNames.includes('permissions')) {
        await client.execute(`ALTER TABLE users ADD COLUMN permissions TEXT`);
      }
      if (!colNames.includes('status')) {
        await client.execute(`ALTER TABLE users ADD COLUMN status TEXT DEFAULT 'active'`);
      }

      // Check if users table has old CHECK constraint on role
      const tableDefRs = await client.execute("SELECT sql FROM sqlite_master WHERE type='table' AND name='users'");
      const tableSql = tableDefRs.rows[0]?.sql || '';
      if (tableSql.includes("CHECK(role IN ('admin', 'personnel', 'super_admin'))")) {
        console.log('Migrating users table to support enterprise RBAC roles...');
        const updatedColsRs = await client.execute('PRAGMA table_info(users)');
        const existingColumns = updatedColsRs.rows.map(c => c.name).join(', ');
        await client.batch([
          "PRAGMA foreign_keys=OFF",
          "DROP TABLE IF EXISTS users_rbac_temp",
          `CREATE TABLE users_rbac_temp (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            tc TEXT UNIQUE NOT NULL,
            password TEXT NOT NULL,
            role TEXT NOT NULL DEFAULT 'personnel',
            must_change_password BOOLEAN DEFAULT 1,
            company_id INTEGER,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            name TEXT,
            email TEXT,
            permissions TEXT,
            status TEXT DEFAULT 'active',
            FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE SET NULL
          )`,
          `INSERT INTO users_rbac_temp (${existingColumns}) SELECT ${existingColumns} FROM users`,
          "DROP TABLE users",
          "ALTER TABLE users_rbac_temp RENAME TO users",
          "PRAGMA foreign_keys=ON"
        ], "write");
        console.log('Users table successfully upgraded for RBAC roles.');
      }
    } catch (uMigErr) {
      console.warn('RBAC users tablosu kolon/rol senkronizasyon uyarısı:', uMigErr.message);
    }

    // Evrak Havuzu (Arka Plan AI Kuyruğu)
    await client.execute(`
      CREATE TABLE IF NOT EXISTS evrak_havuzu (
        id TEXT PRIMARY KEY,
        company_id INTEGER NOT NULL,
        yon TEXT DEFAULT 'ALIS',
        dosya_adi TEXT,
        mime_type TEXT,
        dosya_yolu TEXT,
        durum TEXT DEFAULT 'bekliyor',
        hata_mesaji TEXT,
        fatura_no TEXT,
        fatura_tarihi TEXT,
        cari_adi TEXT,
        cari_vkn TEXT,
        mal_hizmet TEXT,
        matrah REAL DEFAULT 0,
        kdv_orani REAL DEFAULT 20,
        kdv_tutari REAL DEFAULT 0,
        kdv1 REAL DEFAULT 0,
        kdv10 REAL DEFAULT 0,
        kdv20 REAL DEFAULT 0,
        oiv_tutari REAL DEFAULT 0,
        toplam_tutar REAL DEFAULT 0,
        muhasebe_kodu TEXT,
        karsi_hesap_kodu TEXT,
        odeme_sekli TEXT,
        mahsup_satirlari TEXT,
        ai_raw_json TEXT,
        aktarilan_fatura_id TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // Evrak Havuzu locked_at kolonu (çoklu sunucu ve asılı kalma koruması)
    try {
      const ehCols = await client.execute(`PRAGMA table_info(evrak_havuzu)`);
      if (!ehCols.rows.some(col => col.name === 'locked_at')) {
        await client.execute(`ALTER TABLE evrak_havuzu ADD COLUMN locked_at DATETIME`);
      }
    } catch { }

    // ÖKC Fiş & Z Raporu (Hibrit Yerel OCR + AI) Ayrı Modül Tablosu
    await client.execute(`
      CREATE TABLE IF NOT EXISTS okc_fis_z_raporlari (
        id TEXT PRIMARY KEY,
        company_id INTEGER NOT NULL,
        belge_tipi TEXT NOT NULL DEFAULT 'okc_fis',
        tarih TEXT,
        saat TEXT,
        belge_no TEXT,
        z_no TEXT,
        eku_no TEXT,
        vkn_tckn TEXT,
        unvan TEXT,
        isyeri_adi TEXT,
        matrah REAL DEFAULT 0,
        kdv_tutari REAL DEFAULT 0,
        toplam_tutar REAL DEFAULT 0,
        kdv0_matrah REAL DEFAULT 0,
        kdv1_matrah REAL DEFAULT 0,
        kdv1_tutar REAL DEFAULT 0,
        kdv10_matrah REAL DEFAULT 0,
        kdv10_tutar REAL DEFAULT 0,
        kdv20_matrah REAL DEFAULT 0,
        kdv20_tutar REAL DEFAULT 0,
        nakit_tutar REAL DEFAULT 0,
        kredi_karti_tutar REAL DEFAULT 0,
        yemek_karti_tutar REAL DEFAULT 0,
        odeme_yontemi TEXT DEFAULT 'NAKIT',
        gider_satis_hesap_kodu TEXT,
        kasa_hesap_kodu TEXT DEFAULT '100.01',
        pos_hesap_kodu TEXT DEFAULT '108.01',
        karsi_hesap_kodu TEXT DEFAULT '100.01',
        aciklama TEXT,
        okuma_yontemi TEXT DEFAULT 'yerel_ocr',
        ocr_guven REAL DEFAULT 0,
        ham_ocr_metni TEXT,
        dosya_adi TEXT,
        dosya_yolu TEXT,
        durum TEXT DEFAULT 'bekliyor',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // ============================================================
    // STOK FIFO MALİYET, PARTİ TAHSİS, EK MALİYET, FATURASIZ & DENETİM ŞEMASI
    // ============================================================
    try {
      const suCols = (await client.execute('PRAGMA table_info(stok_urunler)')).rows.map(c => c.name);
      if (!suCols.includes('urun_tipi')) {
        await client.execute("ALTER TABLE stok_urunler ADD COLUMN urun_tipi TEXT DEFAULT 'STOK'");
      }
      if (!suCols.includes('birim_carpani')) {
        await client.execute('ALTER TABLE stok_urunler ADD COLUMN birim_carpani REAL DEFAULT 1');
      }

      const shCols = (await client.execute('PRAGMA table_info(stok_hareketler)')).rows.map(c => c.name);
      if (!shCols.includes('kalem_ref')) {
        await client.execute('ALTER TABLE stok_hareketler ADD COLUMN kalem_ref TEXT');
      }
      if (!shCols.includes('birim_maliyet')) {
        await client.execute('ALTER TABLE stok_hareketler ADD COLUMN birim_maliyet REAL');
      }
      if (!shCols.includes('satis_birim_fiyat')) {
        await client.execute('ALTER TABLE stok_hareketler ADD COLUMN satis_birim_fiyat REAL');
      }
      if (!shCols.includes('maliyet_durumu')) {
        await client.execute("ALTER TABLE stok_hareketler ADD COLUMN maliyet_durumu TEXT DEFAULT 'KESIN'");
      }
      if (!shCols.includes('kaynak_tipi')) {
        await client.execute("ALTER TABLE stok_hareketler ADD COLUMN kaynak_tipi TEXT DEFAULT 'FATURA'");
      }
      if (!shCols.includes('doviz_kuru')) {
        await client.execute('ALTER TABLE stok_hareketler ADD COLUMN doviz_kuru REAL DEFAULT 1');
      }
      if (!shCols.includes('para_birimi')) {
        await client.execute("ALTER TABLE stok_hareketler ADD COLUMN para_birimi TEXT DEFAULT 'TRY'");
      }
      if (!shCols.includes('bagli_hareket_id')) {
        await client.execute('ALTER TABLE stok_hareketler ADD COLUMN bagli_hareket_id TEXT');
      }

      const sfCols = (await client.execute('PRAGMA table_info(satis_faturalari)')).rows.map(c => c.name);
      if (!sfCols.includes('iade_edilen_fatura_id')) {
        await client.execute('ALTER TABLE satis_faturalari ADD COLUMN iade_edilen_fatura_id TEXT');
      }

      const afCols = (await client.execute('PRAGMA table_info(alis_faturalari)')).rows.map(c => c.name);
      if (!afCols.includes('iade_edilen_fatura_id')) {
        await client.execute('ALTER TABLE alis_faturalari ADD COLUMN iade_edilen_fatura_id TEXT');
      }
    } catch (fifoAlterErr) {
      console.warn('Stok FIFO kolon ekleme uyarısı:', fifoAlterErr.message);
    }

    // 1. FIFO Parti Tahsisleri (Tek doğru kaynak: GIRIS hareketleri partidir, tüketimler burada tutulur)
    await client.execute(`
      CREATE TABLE IF NOT EXISTS stok_lot_tahsisleri (
        id TEXT PRIMARY KEY,
        company_id INTEGER NOT NULL,
        cikis_hareket_id TEXT NOT NULL,
        giris_hareket_id TEXT,
        urun_id TEXT NOT NULL,
        depo_id TEXT NOT NULL,
        miktar REAL NOT NULL,
        birim_maliyet REAL NOT NULL DEFAULT 0,
        tutar REAL NOT NULL DEFAULT 0,
        tahsis_tipi TEXT NOT NULL DEFAULT 'OTOMATIK_FIFO',
        iptal BOOLEAN DEFAULT 0,
        aciklama TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // 2. Hizmet Maliyetleri & Doğrudan Ek Maliyetler (Alış partisine veya Satış faturasına bağlanabilir)
    await client.execute(`
      CREATE TABLE IF NOT EXISTS satis_maliyet_kalemleri (
        id TEXT PRIMARY KEY,
        company_id INTEGER NOT NULL,
        hedef_tipi TEXT NOT NULL DEFAULT 'SATIS_FATURA',
        fatura_id TEXT NOT NULL,
        kalem_ref TEXT,
        urun_id TEXT,
        maliyet_turu TEXT NOT NULL DEFAULT 'HIZMET_MALIYETI',
        dagitim_yontemi TEXT DEFAULT 'DOGRUDAN',
        tutar REAL NOT NULL DEFAULT 0,
        tarih TEXT,
        aciklama TEXT,
        bagli_alis_fatura_id TEXT,
        belgeli BOOLEAN DEFAULT 1,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // 3. Operasyonel Faturasız İşlemler (KDV, Luca ve GİB akışlarından tamamen izole)
    await client.execute(`
      CREATE TABLE IF NOT EXISTS faturasiz_islemler (
        id TEXT PRIMARY KEY,
        company_id INTEGER NOT NULL,
        islem_tipi TEXT NOT NULL,
        islem_no TEXT,
        tarih TEXT NOT NULL,
        cari_id TEXT,
        taraf_adi TEXT,
        depo_id TEXT,
        toplam_tutar REAL DEFAULT 0,
        para_birimi TEXT DEFAULT 'TRY',
        doviz_kuru REAL DEFAULT 1,
        belge_durumu TEXT DEFAULT 'BELGESIZ',
        aciklama TEXT,
        iptal BOOLEAN DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
    `);

    await client.execute(`
      CREATE TABLE IF NOT EXISTS faturasiz_islem_kalemleri (
        id TEXT PRIMARY KEY,
        company_id INTEGER NOT NULL,
        islem_id TEXT NOT NULL,
        kalem_ref TEXT NOT NULL,
        urun_id TEXT,
        urun_tipi TEXT DEFAULT 'STOK',
        urun_adi TEXT,
        depo_id TEXT,
        miktar REAL NOT NULL DEFAULT 1,
        birim TEXT DEFAULT 'Adet',
        birim_fiyat REAL NOT NULL DEFAULT 0,
        tutar REAL NOT NULL DEFAULT 0,
        aciklama TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (islem_id) REFERENCES faturasiz_islemler(id) ON DELETE CASCADE
      );
    `);

    // 4. Manuel Maliyet & Yeniden Hesaplama Denetim İzi (Audit Log)
    await client.execute(`
      CREATE TABLE IF NOT EXISTS stok_maliyet_denetim (
        id TEXT PRIMARY KEY,
        company_id INTEGER NOT NULL,
        islem_tipi TEXT NOT NULL,
        urun_id TEXT,
        depo_id TEXT,
        cikis_hareket_id TEXT,
        fatura_id TEXT,
        eski_deger_json TEXT,
        yeni_deger_json TEXT,
        kullanici_id INTEGER,
        kullanici_adi TEXT,
        aciklama TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // 5. Kapanmış Dönem Kilidi (Kilitli tarih ve öncesinde izinsiz yeniden hesaplamayı engeller)
    await client.execute(`
      CREATE TABLE IF NOT EXISTS stok_donem_kilitleri (
        id TEXT PRIMARY KEY,
        company_id INTEGER NOT NULL,
        bitis_tarihi TEXT NOT NULL,
        aciklama TEXT,
        kilitleyen_kullanici TEXT,
        aktif BOOLEAN DEFAULT 1,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // 6. Demirbaş ve Amortisman Yönetimi Modülü Tabloları (mevcut tablolara dokunmadan eklenir)
    await client.execute(`
      CREATE TABLE IF NOT EXISTS demirbas_gruplari (
        id TEXT PRIMARY KEY,
        company_id INTEGER NOT NULL,
        kod TEXT NOT NULL,
        ad TEXT NOT NULL,
        faydali_omur INTEGER NOT NULL DEFAULT 5,
        amortisman_orani REAL NOT NULL DEFAULT 20,
        yontem TEXT NOT NULL DEFAULT 'normal',
        yururluk_tarihi TEXT,
        kaynak_mevzuat TEXT,
        aktif_hesap_kodu TEXT DEFAULT '255',
        gider_hesap_kodu TEXT DEFAULT '770.05',
        birikmis_hesap_kodu TEXT DEFAULT '257.01',
        satis_kar_hesap_kodu TEXT DEFAULT '679',
        satis_zarar_hesap_kodu TEXT DEFAULT '689',
        kist_varsayilan INTEGER DEFAULT 0,
        binek_otomobil INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(company_id, kod)
      );
    `);

    await client.execute(`
      CREATE TABLE IF NOT EXISTS demirbaslar (
        id TEXT PRIMARY KEY,
        company_id INTEGER NOT NULL,
        demirbas_kodu TEXT NOT NULL,
        demirbas_adi TEXT NOT NULL,
        grup_id TEXT,
        grup_adi TEXT,
        alis_tarihi TEXT NOT NULL,
        aktife_giris_tarihi TEXT NOT NULL,
        fatura_id TEXT,
        fatura_no TEXT,
        fatura_kalem_ref TEXT,
        satici_adi TEXT,
        satici_vkn TEXT,
        alis_bedeli REAL NOT NULL DEFAULT 0,
        kdv_tutari REAL NOT NULL DEFAULT 0,
        amortismana_tabi_deger REAL NOT NULL DEFAULT 0,
        amortisman_yontemi TEXT NOT NULL DEFAULT 'normal',
        faydali_omur INTEGER NOT NULL DEFAULT 5,
        amortisman_orani REAL NOT NULL DEFAULT 20,
        kist_uygulansin INTEGER DEFAULT 0,
        binek_otomobil INTEGER DEFAULT 0,
        binek_maliyet_siniri REAL,
        onceki_birikmis_amortisman REAL NOT NULL DEFAULT 0,
        onceki_detay_var INTEGER DEFAULT 0,
        son_amortisman_donemi TEXT,
        durum TEXT NOT NULL DEFAULT 'aktif',
        satis_tarihi TEXT,
        satis_bedeli REAL,
        satis_kar_zarar REAL,
        kaynak_tipi TEXT NOT NULL DEFAULT 'manuel',
        aciklama TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(company_id, demirbas_kodu)
      );
    `);

    await client.execute(`
      CREATE TABLE IF NOT EXISTS demirbas_fatura_baglantilari (
        id TEXT PRIMARY KEY,
        company_id INTEGER NOT NULL,
        fatura_id TEXT NOT NULL,
        kalem_index INTEGER NOT NULL,
        kalem_aciklama TEXT,
        kalem_tutar REAL DEFAULT 0,
        demirbas_id TEXT NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(company_id, fatura_id, kalem_index)
      );
    `);

    await client.execute(`
      CREATE TABLE IF NOT EXISTS demirbas_amortisman_kayitlari (
        id TEXT PRIMARY KEY,
        company_id INTEGER NOT NULL,
        demirbas_id TEXT NOT NULL,
        donem_yil INTEGER NOT NULL,
        donem_ay INTEGER,
        kaynak TEXT NOT NULL DEFAULT 'sistem_hesap',
        raporlama_tipi TEXT NOT NULL DEFAULT 'vergi',
        yontem TEXT NOT NULL DEFAULT 'normal',
        matrah REAL NOT NULL DEFAULT 0,
        oran REAL NOT NULL DEFAULT 0,
        tutar REAL NOT NULL DEFAULT 0,
        onceki_birikmis REAL NOT NULL DEFAULT 0,
        yeni_birikmis REAL NOT NULL DEFAULT 0,
        kalan_net_deger REAL NOT NULL DEFAULT 0,
        kkeg_tutari REAL NOT NULL DEFAULT 0,
        fis_id TEXT,
        aciklama TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
    `);

    await client.execute(`
      CREATE TABLE IF NOT EXISTS demirbas_muhasebe_fisleri (
        id TEXT PRIMARY KEY,
        company_id INTEGER NOT NULL,
        fis_no TEXT,
        fis_tarihi TEXT NOT NULL,
        donem_yil INTEGER NOT NULL,
        donem_ay INTEGER,
        fis_tipi TEXT NOT NULL DEFAULT 'amortisman',
        toplam_borc REAL NOT NULL DEFAULT 0,
        toplam_alacak REAL NOT NULL DEFAULT 0,
        durum TEXT NOT NULL DEFAULT 'taslak',
        satirlar_json TEXT NOT NULL DEFAULT '[]',
        aciklama TEXT,
        created_by TEXT,
        onay_tarihi TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
    `);

    await client.execute(`
      CREATE TABLE IF NOT EXISTS demirbas_islemleri (
        id TEXT PRIMARY KEY,
        company_id INTEGER NOT NULL,
        demirbas_id TEXT NOT NULL,
        islem_tipi TEXT NOT NULL,
        tarih TEXT NOT NULL,
        birikmis_amortisman REAL DEFAULT 0,
        net_defter_degeri REAL DEFAULT 0,
        satis_bedeli REAL DEFAULT 0,
        kar_zarar REAL DEFAULT 0,
        fis_id TEXT,
        aciklama TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // Tüm modüller için performans indeksleri
    try {
      await client.batch([
        "CREATE INDEX IF NOT EXISTS idx_demirbas_company_durum ON demirbaslar(company_id, durum)",
        "CREATE INDEX IF NOT EXISTS idx_demirbas_company_fatura ON demirbaslar(company_id, fatura_id)",
        "CREATE INDEX IF NOT EXISTS idx_demirbas_fatura_bag ON demirbas_fatura_baglantilari(company_id, fatura_id)",
        "CREATE INDEX IF NOT EXISTS idx_demirbas_amort_asset ON demirbas_amortisman_kayitlari(company_id, demirbas_id, donem_yil)",
        "CREATE INDEX IF NOT EXISTS idx_demirbas_amort_donem ON demirbas_amortisman_kayitlari(company_id, donem_yil, donem_ay, raporlama_tipi)",
        "CREATE INDEX IF NOT EXISTS idx_demirbas_fis_donem ON demirbas_muhasebe_fisleri(company_id, donem_yil, donem_ay, fis_tipi, durum)",
        "CREATE INDEX IF NOT EXISTS idx_demirbas_islem_asset ON demirbas_islemleri(company_id, demirbas_id)",
        "CREATE INDEX IF NOT EXISTS idx_lot_tahsis_cikis ON stok_lot_tahsisleri(company_id, cikis_hareket_id, iptal)",
        "CREATE INDEX IF NOT EXISTS idx_lot_tahsis_giris ON stok_lot_tahsisleri(company_id, giris_hareket_id, iptal)",
        "CREATE INDEX IF NOT EXISTS idx_lot_tahsis_urun_depo ON stok_lot_tahsisleri(company_id, urun_id, depo_id, iptal)",
        "CREATE INDEX IF NOT EXISTS idx_sh_company_fatura_kalem ON stok_hareketler(company_id, bagli_fatura_id, kalem_ref)",
        "CREATE INDEX IF NOT EXISTS idx_satis_maliyet_fatura ON satis_maliyet_kalemleri(company_id, hedef_tipi, fatura_id)",
        "CREATE INDEX IF NOT EXISTS idx_faturasiz_company_tarih ON faturasiz_islemler(company_id, islem_tipi, tarih DESC)",
        "CREATE INDEX IF NOT EXISTS idx_faturasiz_kalem_islem ON faturasiz_islem_kalemleri(company_id, islem_id)",
        "CREATE INDEX IF NOT EXISTS idx_stok_denetim_company ON stok_maliyet_denetim(company_id, created_at DESC)",
        "CREATE INDEX IF NOT EXISTS idx_stok_donem_kilit ON stok_donem_kilitleri(company_id, aktif, bitis_tarihi DESC)",
        "CREATE INDEX IF NOT EXISTS idx_okc_company_tip_tarih ON okc_fis_z_raporlari(company_id, belge_tipi, tarih DESC)",
        "CREATE INDEX IF NOT EXISTS idx_okc_company_created ON okc_fis_z_raporlari(company_id, created_at DESC)",
        "CREATE INDEX IF NOT EXISTS idx_stok_urunler_company_name ON stok_urunler(company_id, urun_adi)",
        "CREATE INDEX IF NOT EXISTS idx_stok_hareketler_company_tarih ON stok_hareketler(company_id, tarih DESC)",
        "CREATE INDEX IF NOT EXISTS idx_stok_hareketler_company_urun ON stok_hareketler(company_id, urun_id, iptal)",
        "CREATE INDEX IF NOT EXISTS idx_stok_hareketler_company_fatura ON stok_hareketler(company_id, bagli_fatura_id)",
        "CREATE INDEX IF NOT EXISTS idx_stok_depolar_company_kod ON stok_depolar(company_id, kod)",
        "CREATE INDEX IF NOT EXISTS idx_stok_kategoriler_company_ad ON stok_kategoriler(company_id, ad)",
        "CREATE INDEX IF NOT EXISTS idx_alis_company_tarih ON alis_faturalari(company_id, fatura_tarihi DESC)",
        "CREATE INDEX IF NOT EXISTS idx_alis_company_olusturma ON alis_faturalari(company_id, olusturma_tarihi DESC)",
        "CREATE INDEX IF NOT EXISTS idx_alis_company_uuid ON alis_faturalari(company_id, gib_uuid)",
        "CREATE INDEX IF NOT EXISTS idx_alis_company_vkn_no ON alis_faturalari(company_id, tedarikci_vkn, fatura_no)",
        "CREATE INDEX IF NOT EXISTS idx_satis_company_tarih ON satis_faturalari(company_id, fatura_tarihi DESC)",
        "CREATE INDEX IF NOT EXISTS idx_satis_company_olusturma ON satis_faturalari(company_id, olusturma_tarihi DESC)",
        "CREATE INDEX IF NOT EXISTS idx_satis_company_uuid ON satis_faturalari(company_id, gib_uuid)",
        "CREATE INDEX IF NOT EXISTS idx_satis_company_no ON satis_faturalari(company_id, fatura_no)",
        "CREATE INDEX IF NOT EXISTS idx_ch_company_tarih ON cari_hareketler(company_id, tarih DESC)",
        "CREATE INDEX IF NOT EXISTS idx_ch_company_banka ON cari_hareketler(company_id, banka_id)",
        "CREATE INDEX IF NOT EXISTS idx_ch_company_cari ON cari_hareketler(company_id, cari_id)",
        "CREATE INDEX IF NOT EXISTS idx_ch_company_fatura ON cari_hareketler(company_id, bagli_fatura_id)",
        "CREATE INDEX IF NOT EXISTS idx_ch_company_hash ON cari_hareketler(company_id, islem_hash)",
        "CREATE INDEX IF NOT EXISTS idx_cariler_company_vkn ON cariler(company_id, vkn_tckn)",
        "CREATE INDEX IF NOT EXISTS idx_tahsilat_company_fatura ON fatura_tahsilatlar(company_id, fatura_id)",
        "CREATE INDEX IF NOT EXISTS idx_evrak_queue ON evrak_havuzu(durum, created_at)",
        "CREATE INDEX IF NOT EXISTS idx_evrak_company ON evrak_havuzu(company_id, created_at DESC)",
        "CREATE INDEX IF NOT EXISTS idx_mutabakat_company ON mutabakatlar(company_id, olusturma_tarihi DESC)",
        "CREATE INDEX IF NOT EXISTS idx_teklif_kalem_tid ON teklif_kalemleri(teklif_id)",
        "CREATE INDEX IF NOT EXISTS idx_siparis_kalem_sid ON siparis_kalemleri(siparis_id)",
        "CREATE INDEX IF NOT EXISTS idx_pointage_company_date ON pointage(company_id, date)"
      ], "write");
    } catch (idxErr) {
      console.warn('Performans indeks oluşturma uyarısı:', idxErr.message);
    }

    await client.execute({
      sql: `INSERT INTO schema_migrations (id, version, updated_at)
            VALUES (1, ?, CURRENT_TIMESTAMP)
            ON CONFLICT(id) DO UPDATE SET version = excluded.version, updated_at = CURRENT_TIMESTAMP`,
      args: [SCHEMA_VERSION]
    });

    console.log('Turso Database schema initialized successfully.');

    // Luca Tablosu İçin Ekstra Doğrulama
    try {
      const lucaRes = await client.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='luca_hesap_plani'");
      if (lucaRes.rows.length === 0) {
        console.warn('CRITICAL: luca_hesap_plani table was not created during init!');
      } else {
        console.log('Verified: luca_hesap_plani table is ready.');
      }
    } catch (e) {
      console.error('Check luca table error:', e);
    }

  } catch (err) {
    console.error('Error initializing Turso schema:', err);
    throw err;
  }
}
