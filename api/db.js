import { createClient } from '@libsql/client';
import 'dotenv/config';
import bcrypt from 'bcryptjs';

const url = process.env.TURSO_URL;
const authToken = process.env.TURSO_AUTH_TOKEN;

export const client = url ? createClient({
  url: url,
  authToken: authToken,
}) : null;

export async function initDb() {
  console.log('Initializing Turso Database Schema...');
  
  if (!client) {
    console.error('Cannot initialize database: client is null.');
    return;
  }

  try {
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

    // ... (All other tables)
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
      'cariler','cari_hareketler','satis_faturalari','alis_faturalari',
      'cek_senetler','banka_hesaplari','masraf_kurallari','kesilecek_faturalar',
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
          // Stok Hareketleri Ek Sütunlar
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
        } catch (e) {}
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
    } catch(e) { console.error('Error syncing iskonto columns', e) }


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
    } catch (e) {}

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
    } catch (e) {}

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
    } catch (e) {}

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

    // Stok modülü performans indeksleri
    try {
      await client.batch([
        "CREATE INDEX IF NOT EXISTS idx_stok_urunler_company_name ON stok_urunler(company_id, urun_adi)",
        "CREATE INDEX IF NOT EXISTS idx_stok_hareketler_company_tarih ON stok_hareketler(company_id, tarih DESC)",
        "CREATE INDEX IF NOT EXISTS idx_stok_hareketler_company_urun ON stok_hareketler(company_id, urun_id, iptal)",
        "CREATE INDEX IF NOT EXISTS idx_stok_depolar_company_kod ON stok_depolar(company_id, kod)",
        "CREATE INDEX IF NOT EXISTS idx_stok_kategoriler_company_ad ON stok_kategoriler(company_id, ad)"
      ], "write");
    } catch (idxErr) {
      console.warn('Stok indeks oluşturma uyarısı:', idxErr.message);
    }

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
