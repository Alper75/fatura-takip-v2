import { client } from '../db.js';
import { v4 as uuidv4 } from 'uuid';
import { XMLParser } from 'fast-xml-parser';
import AdmZip from 'adm-zip';
import { ElogoClient } from './elogoClient.js';
import { UyumsoftClient } from './uyumsoftClient.js';
import { createFaturaClient } from '../fatura-client.js';
import { gibSessionManager } from '../gibSessionManager.js';
import { telegramBotService } from './telegramBot.js';
import { stockSyncService } from './stockSyncService.js';
import { createSpecialTaxAccumulator } from '../utils/ublTaxClassifier.js';
import { parseUblArchiveOrXmlAsync, parseUblDocument } from './ublParser.js';

class AutoInvoiceFetcherService {
  constructor() {
    this.schedulerTimer = null;
    this.isScanning = new Map(); // companyId -> boolean lock
  }

  async getCompanySettings(companyId) {
    const keys = [
      'auto_sync_enabled',
      'auto_sync_provider',
      'auto_sync_direction', // 'both' | 'incoming' | 'outgoing'
      'auto_sync_interval_mins',
      'auto_sync_notify_telegram',
      'auto_sync_last_run',
      'auto_sync_last_status',
      'elogo_username',
      'elogo_password',
      'elogo_is_test',
      'uyumsoft_username',
      'uyumsoft_password',
      'uyumsoft_is_test',
      'gib_username',
      'gib_password'
    ];
    const placeholders = keys.map(() => '?').join(',');
    const rs = await client.execute({
      sql: `SELECT setting_key, setting_value FROM company_settings WHERE company_id = ? AND setting_key IN (${placeholders})`,
      args: [companyId, ...keys]
    });

    const settings = {
      auto_sync_enabled: 'false',
      auto_sync_provider: 'elogo',
      auto_sync_direction: 'both',
      auto_sync_interval_mins: '60',
      auto_sync_notify_telegram: 'true',
      auto_sync_last_run: null,
      auto_sync_last_status: null,
      elogo_is_test: 'false',
      uyumsoft_is_test: 'false'
    };

    for (const row of rs.rows) {
      settings[row.setting_key] = row.setting_value;
    }

    return settings;
  }

  async saveCompanySettings(companyId, updates) {
    for (const [key, val] of Object.entries(updates)) {
      if (val !== undefined && val !== null) {
        await client.execute({
          sql: `INSERT INTO company_settings (company_id, setting_key, setting_value) 
                VALUES (?, ?, ?) 
                ON CONFLICT(company_id, setting_key) DO UPDATE SET setting_value = ?`,
          args: [companyId, key, String(val), String(val)]
        });
      }
    }
  }

  async getLogs(companyId, limit = 25) {
    try {
      const rs = await client.execute({
        sql: `SELECT id, provider, run_at, status, new_count, details 
              FROM auto_sync_logs 
              WHERE company_id = ? 
              ORDER BY run_at DESC 
              LIMIT ?`,
        args: [companyId, limit]
      });
      return rs.rows;
    } catch (e) {
      console.warn('[AutoInvoiceFetcher] Log çekme uyarısı:', e.message);
      return [];
    }
  }

  async addLog(companyId, provider, status, newCount, details) {
    try {
      const id = 'asl_' + Date.now().toString() + Math.random().toString(36).substr(2, 4);
      await client.execute({
        sql: `INSERT INTO auto_sync_logs (id, company_id, provider, run_at, status, new_count, details) 
              VALUES (?, ?, ?, ?, ?, ?, ?)`,
        args: [id, companyId, provider, new Date().toISOString(), status, newCount, details]
      });
    } catch (e) {
      console.warn('[AutoInvoiceFetcher] Log yazma hatası:', e.message);
    }
  }

  /**
   * Bir firmanın gelen (Alış) ve giden (Satış) faturalarını sağlayıcı üzerinden tara ve yeni olanları içeri aktar.
   * İşletme Defteri ve Bilanço firmaları ile tam uyumlu çalışır.
   */
  async scanCompany(companyId, trigger = 'manual') {
    if (this.isScanning.get(companyId)) {
      return { success: false, message: 'Bu firma için tarama işlemi zaten devam ediyor.' };
    }

    this.isScanning.set(companyId, true);
    const settings = await this.getCompanySettings(companyId);
    const provider = settings.auto_sync_provider || 'elogo';
    const nowIso = new Date().toISOString();

    // Şirket defter türü tespiti (Bilanço mu İşletme Defteri mi?)
    let isIsletme = false;
    try {
      const compRs = await client.execute({
        sql: 'SELECT company_type FROM companies WHERE id = ?',
        args: [companyId]
      });
      const cType = (compRs.rows[0]?.company_type || '').toUpperCase();
      isIsletme = cType.includes('İŞLETME') || cType.includes('ISLETME');
    } catch (e) { }

    settings.isIsletme = isIsletme;

    console.log(`[AutoInvoiceFetcher] Tarama başlatıldı: Company ${companyId} (${isIsletme ? 'İşletme Defteri' : 'Bilanço'}), Provider: ${provider}, Yön: ${settings.auto_sync_direction}, Tetikleyici: ${trigger}`);

    try {
      let result;
      if (provider === 'elogo') {
        result = await this._scanElogo(companyId, settings);
      } else if (provider === 'uyumsoft') {
        result = await this._scanUyumsoft(companyId, settings);
      } else if (provider === 'gib') {
        result = await this._scanGib(companyId, settings);
      } else {
        throw new Error(`Bilinmeyen sağlayıcı: ${provider}`);
      }

      await this.saveCompanySettings(companyId, {
        auto_sync_last_run: nowIso,
        auto_sync_last_status: 'success'
      });

      const newInvs = result.newInvoices || [];
      const alisCount = newInvs.filter(i => i.tip !== 'satis').length;
      const satisCount = newInvs.filter(i => i.tip === 'satis').length;

      let details = '';
      if (newInvs.length > 0) {
        details = `${newInvs.length} yeni fatura sisteme aktarıldı (Alış/Gider: ${alisCount}, Satış/Gelir: ${satisCount}): ` +
          newInvs.slice(0, 5).map(i => `${i.faturaNo} (${i.tip === 'satis' ? i.aliciAdi : i.tedarikciAdi})`).join(', ');
        if (newInvs.length > 5) details += ` ve ${newInvs.length - 5} fatura daha.`;
      } else {
        details = result.totalFound ? `${result.totalFound} fatura kontrol edildi, yeni fatura yok.` : 'Yeni fatura bulunamadı.';
      }

      await this.addLog(companyId, provider, 'success', newInvs.length, details);

      // Telegram Bildirimi Gönder
      if (newInvs.length > 0 && settings.auto_sync_notify_telegram === 'true') {
        await this._sendTelegramNotification(companyId, newInvs, provider, isIsletme);
      }

      return {
        success: true,
        provider,
        newCount: newInvs.length,
        alisCount,
        satisCount,
        newInvoices: newInvs,
        message: details
      };
    } catch (error) {
      console.error(`[AutoInvoiceFetcher] Tarama Hatası (Company ${companyId}):`, error);
      await this.saveCompanySettings(companyId, {
        auto_sync_last_run: nowIso,
        auto_sync_last_status: 'error'
      });
      await this.addLog(companyId, provider, 'error', 0, 'Hata: ' + error.message);
      return {
        success: false,
        provider,
        message: error.message
      };
    } finally {
      this.isScanning.set(companyId, false);
    }
  }

  // --- 1. eLogo Tarama (Alış & Satış) ---
  async _scanElogo(companyId, settings) {
    if (!settings.elogo_username || !settings.elogo_password) {
      throw new Error('eLogo kullanıcı adı ve şifresi tanımlı değil.');
    }

    const elogo = new ElogoClient(settings.elogo_username, settings.elogo_password, settings.elogo_is_test === 'true');
    const endDate = new Date().toISOString();
    const beginDateObj = new Date();
    beginDateObj.setDate(beginDateObj.getDate() - 15); // Son 15 gün
    const beginDate = beginDateObj.toISOString();

    const direction = settings.auto_sync_direction || 'both';
    const scanIncoming = direction === 'both' || direction === 'incoming';
    const scanOutgoing = direction === 'both' || direction === 'outgoing';
    const isIsletme = !!settings.isIsletme;

    const newInvoices = [];
    let totalFound = 0;
    const ublParser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_', removeNSPrefix: true, parseTagValue: false });

    // 1.1 GELEN (ALIŞ) FATURALARI
    if (scanIncoming) {
      try {
        const response = await elogo.getDocumentList('EINVOICE', beginDate, endDate, 2, 1);
        if (response.success) {
          const docListRaw = response.data?.docList?.Document || response.data?.docList?.document || response.data?.GetDocumentListResult?.document || [];
          const documents = Array.isArray(docListRaw) ? docListRaw : (docListRaw ? [docListRaw] : []);
          totalFound += documents.length;

          for (const doc of documents) {
            const uuid = doc.documentUuid || doc.uuid;
            const docNo = doc.documentId || '';
            const exists = await this._isInvoiceExists(companyId, uuid, docNo, 'alis');
            if (exists || !uuid) continue;

            const docDataRes = await elogo.getDocumentData(uuid);
            if (!docDataRes.success || !docDataRes.data?.document?.binaryData?.Value) continue;

            const invoiceData = await parseUblArchiveOrXmlAsync(docDataRes.data.document.binaryData.Value, {
              direction: 'incoming',
              defaultDocNo: docNo,
              uuid
            });
            if (!invoiceData) continue;
            if (await this._isInvoiceExists(companyId, uuid, invoiceData.faturaNo, 'alis', invoiceData.tedarikciVkn)) continue;

            const saved = await this._saveIncomingInvoice(companyId, invoiceData, isIsletme);
            if (saved) newInvoices.push(saved);
          }
        }
      } catch (err) {
        console.warn('[AutoInvoiceFetcher] eLogo Alış tarama hatası:', err.message);
      }
    }

    // 1.2 GİDEN (SATIŞ) FATURALARI (e-Fatura & e-Arşiv)
    if (scanOutgoing) {
      const outDocTypes = ['EINVOICE', 'EARCHIVE'];
      for (const dType of outDocTypes) {
        try {
          const response = await elogo.getDocumentList(dType, beginDate, endDate, 1, 1);
          if (response.success) {
            const docListRaw = response.data?.docList?.Document || response.data?.docList?.document || response.data?.GetDocumentListResult?.document || [];
            const documents = Array.isArray(docListRaw) ? docListRaw : (docListRaw ? [docListRaw] : []);
            totalFound += documents.length;

            for (const doc of documents) {
              const uuid = doc.documentUuid || doc.uuid;
              const docNo = doc.documentId || '';
              const exists = await this._isInvoiceExists(companyId, uuid, docNo, 'satis');
              if (exists || !uuid) continue;

              const docDataRes = await elogo.getDocumentData(uuid, dType);
              if (!docDataRes.success || !docDataRes.data?.document?.binaryData?.Value) continue;

              const invoiceData = await parseUblArchiveOrXmlAsync(docDataRes.data.document.binaryData.Value, {
                direction: 'outgoing',
                defaultDocNo: docNo,
                uuid
              });
              if (!invoiceData) continue;
              if (await this._isInvoiceExists(companyId, uuid, invoiceData.faturaNo, 'satis', invoiceData.aliciVkn)) continue;

              const saved = await this._saveOutgoingInvoice(companyId, invoiceData, isIsletme);
              if (saved) newInvoices.push(saved);
            }
          }
        } catch (err) {
          console.warn(`[AutoInvoiceFetcher] eLogo Satış (${dType}) tarama hatası:`, err.message);
        }
      }
    }

    await elogo.logout().catch(() => { });
    return { totalFound, newInvoices };
  }

  // --- 2. Uyumsoft Tarama (Alış & Satış & e-SMM) ---
  async _scanUyumsoft(companyId, settings) {
    if (!settings.uyumsoft_username || !settings.uyumsoft_password) {
      throw new Error('Uyumsoft kullanıcı adı ve şifresi tanımlı değil.');
    }

    const uyumsoft = new UyumsoftClient(settings.uyumsoft_username, settings.uyumsoft_password, settings.uyumsoft_is_test === 'true');
    const endDate = new Date().toISOString();
    const beginDateObj = new Date();
    beginDateObj.setDate(beginDateObj.getDate() - 15);
    const beginDate = beginDateObj.toISOString();

    const direction = settings.auto_sync_direction || 'both';
    const scanIncoming = direction === 'both' || direction === 'incoming';
    const scanOutgoing = direction === 'both' || direction === 'outgoing';
    const isIsletme = !!settings.isIsletme;

    const newInvoices = [];
    let totalFound = 0;
    const ublParser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_', removeNSPrefix: true, parseTagValue: false });

    // 2.1 GELEN (ALIŞ) FATURALARI
    if (scanIncoming) {
      try {
        const response = await uyumsoft.getDocumentList('EINVOICE', beginDate, endDate, 2, 1);
        if (response.success) {
          const docListRaw = response.data?.docList?.Document || response.data?.docList?.document || response.data?.GetDocumentListResult?.document || [];
          const documents = Array.isArray(docListRaw) ? docListRaw : (docListRaw ? [docListRaw] : []);
          totalFound += documents.length;

          for (const doc of documents) {
            const uuid = doc.documentUuid || doc.uuid;
            const docNo = doc.documentId || '';
            const exists = await this._isInvoiceExists(companyId, uuid, docNo, 'alis');
            if (exists || !uuid) continue;

            const docDataRes = await uyumsoft.getDocumentData(uuid, 2);
            if (!docDataRes.success || !docDataRes.data?.document?.binaryData?.Value) continue;

            const invoiceData = await parseUblArchiveOrXmlAsync(docDataRes.data.document.binaryData.Value, {
              direction: 'incoming',
              defaultDocNo: docNo,
              uuid
            });
            if (!invoiceData) continue;
            if (await this._isInvoiceExists(companyId, uuid, invoiceData.faturaNo, 'alis', invoiceData.tedarikciVkn)) continue;

            const saved = await this._saveIncomingInvoice(companyId, invoiceData, isIsletme);
            if (saved) newInvoices.push(saved);
          }
        }
      } catch (err) {
        console.warn('[AutoInvoiceFetcher] Uyumsoft Alış tarama hatası:', err.message);
      }
    }

    // 2.2 GİDEN (SATIŞ) FATURALARI
    if (scanOutgoing) {
      const outTypes = ['EINVOICE', 'EARCHIVE'];
      for (const dType of outTypes) {
        try {
          const response = await uyumsoft.getDocumentList(dType, beginDate, endDate, 1, 1);
          if (response.success) {
            const docListRaw = response.data?.docList?.Document || response.data?.docList?.document || response.data?.GetDocumentListResult?.document || [];
            const documents = Array.isArray(docListRaw) ? docListRaw : (docListRaw ? [docListRaw] : []);
            totalFound += documents.length;

            for (const doc of documents) {
              const uuid = doc.documentUuid || doc.uuid;
              const docNo = doc.documentId || '';
              const exists = await this._isInvoiceExists(companyId, uuid, docNo, 'satis');
              if (exists || !uuid) continue;

              const docDataRes = await uyumsoft.getDocumentData(uuid, 1);
              if (!docDataRes.success || !docDataRes.data?.document?.binaryData?.Value) continue;

              const invoiceData = await parseUblArchiveOrXmlAsync(docDataRes.data.document.binaryData.Value, {
                direction: 'outgoing',
                defaultDocNo: docNo,
                uuid
              });
              if (!invoiceData) continue;
              if (await this._isInvoiceExists(companyId, uuid, invoiceData.faturaNo, 'satis', invoiceData.aliciVkn)) continue;

              const saved = await this._saveOutgoingInvoice(companyId, invoiceData, isIsletme);
              if (saved) newInvoices.push(saved);
            }
          }
        } catch (err) {
          console.warn(`[AutoInvoiceFetcher] Uyumsoft Satış (${dType}) hatası:`, err.message);
        }
      }
    }

    return { totalFound, newInvoices };
  }

  // --- 3. GİB Portal Tarama (Alış & Satış) ---
  async _scanGib(companyId, settings) {
    if (!settings.gib_username || !settings.gib_password) {
      throw new Error('GİB kullanıcı kodu ve şifresi tanımlı değil.');
    }

    const isTest = process.env.GIB_TEST_MODE === 'true';
    const clientGib = createFaturaClient(isTest ? 'TEST' : 'PROD');
    const token = await gibSessionManager.getSessionToken(clientGib, settings.gib_username, settings.gib_password, isTest ? 'TEST' : 'PROD');

    const toGibDate = (d) => {
      const dd = String(d.getDate()).padStart(2, '0');
      const mm = String(d.getMonth() + 1).padStart(2, '0');
      const yyyy = d.getFullYear();
      return `${dd}/${mm}/${yyyy}`;
    };

    const today = new Date();
    const past15 = new Date();
    past15.setDate(today.getDate() - 15);

    const direction = settings.auto_sync_direction || 'both';
    const scanIncoming = direction === 'both' || direction === 'incoming';
    const scanOutgoing = direction === 'both' || direction === 'outgoing';
    const isIsletme = !!settings.isIsletme;

    const newInvoices = [];
    let totalFound = 0;

    // 3.1 GİDEN (SATIŞ) FATURALARI
    if (scanOutgoing) {
      try {
        const outList = await clientGib.getAllInvoicesByDateRange(token, {
          startDate: toGibDate(past15),
          endDate: toGibDate(today)
        });
        const list = Array.isArray(outList) ? outList : [];
        totalFound += list.length;

        for (const inv of list) {
          const uuid = inv.ettn || inv.uuid || inv.faturaUuid;
          const docNo = inv.belgeNumarasi || inv.faturaNo;
          const exists = await this._isInvoiceExists(companyId, uuid, docNo, 'satis');
          if (exists) continue;

          const issueDate = inv.tarih ? inv.tarih.split('/').reverse().join('-') : new Date().toISOString().split('T')[0];
          const recipientName = inv.aliciUnvanAdSoyad || inv.unvan || 'GİB Müşteri';
          const recipientVkn = inv.aliciVergiNo || inv.vknTckn || '';
          const parseTrNum = (v) => {
            if (typeof v === 'number') return v;
            const s = String(v || '0').trim();
            if (s.includes(',') && s.includes('.')) return parseFloat(s.replace(/\./g, '').replace(',', '.')) || 0;
            if (s.includes(',')) return parseFloat(s.replace(',', '.')) || 0;
            return parseFloat(s) || 0;
          };
          const totalAmount = parseTrNum(inv.odenecek || inv.toplamTutar || inv.vergilerDahilToplamTutar || 0);
          const rawMatrah = parseTrNum(inv.malHizmetToplamTutari || inv.matrah || 0);
          const rawKdv = parseTrNum(inv.hesaplananKdv || inv.kdvTutari || 0);
          const calcMatrah = rawMatrah > 0 ? rawMatrah : (rawKdv > 0 ? Math.max(0, totalAmount - rawKdv) : Math.round((totalAmount / 1.20) * 100) / 100);
          const calcKdv = rawKdv > 0 ? rawKdv : Math.max(0, Math.round((totalAmount - calcMatrah) * 100) / 100);

          let gibParsedDoc = null;
          if (uuid && typeof clientGib.getDownloadURL === 'function') {
            try {
              const axiosMod = (await import('axios')).default;
              const dlUrl = clientGib.getDownloadURL(token, uuid, { signed: true });
              const zipResp = await axiosMod.get(dlUrl, {
                responseType: 'arraybuffer',
                headers: typeof clientGib.buildHeaders === 'function' ? clientGib.buildHeaders() : {},
                timeout: 10000,
              });
              gibParsedDoc = await parseUblArchiveOrXmlAsync(Buffer.from(zipResp.data), {
                direction: 'outgoing',
                defaultDocNo: docNo || '',
                uuid,
              });
            } catch {
              // ZIP/XML indirilemezse liste verisiyle devam et
            }
          }

          const invoiceData = gibParsedDoc
            ? {
                ...gibParsedDoc,
                uuid,
                faturaNo: gibParsedDoc.faturaNo || docNo || `GIB${Date.now()}`,
                faturaTarihi: gibParsedDoc.faturaTarihi || issueDate,
                aliciAdi: gibParsedDoc.aliciAdi && gibParsedDoc.aliciAdi !== 'Bilinmiyor' ? gibParsedDoc.aliciAdi : recipientName,
                aliciVkn: gibParsedDoc.aliciVkn && gibParsedDoc.aliciVkn !== '-' ? gibParsedDoc.aliciVkn : recipientVkn,
              }
            : {
                uuid,
                faturaNo: docNo || `GIB${Date.now()}`,
                faturaTarihi: issueDate,
                aliciAdi: recipientName,
                aliciVkn: recipientVkn,
                toplamTutar: totalAmount,
                kdvOrani: 20,
                kdvTutari: calcKdv,
                matrah: calcMatrah,
                faturaAciklama: isIsletme ? 'GİB İşletme Geliri (Satış Faturası)' : 'GİB e-Arşiv Satış Faturası'
              };

          const saved = await this._saveOutgoingInvoice(companyId, invoiceData, isIsletme);
          if (saved) newInvoices.push(saved);
        }
      } catch (err) {
        console.warn('[AutoInvoiceFetcher] GİB Satış faturaları tarama hatası:', err.message);
      }
    }

    // 3.2 GELEN (ALIŞ) FATURALARI (Adınıza Düzenlenenler)
    if (scanIncoming) {
      try {
        if (typeof clientGib.getAllInvoicesIssuedToMeByDateRange === 'function') {
          const inList = await clientGib.getAllInvoicesIssuedToMeByDateRange(token, {
            startDate: toGibDate(past15),
            endDate: toGibDate(today)
          });
          const list = Array.isArray(inList) ? inList : [];
          totalFound += list.length;

          for (const inv of list) {
            const uuid = inv.ettn || inv.uuid || inv.faturaUuid;
            const docNo = inv.belgeNumarasi || inv.faturaNo;
            const exists = await this._isInvoiceExists(companyId, uuid, docNo, 'alis');
            if (exists) continue;

            const issueDate = inv.tarih ? inv.tarih.split('/').reverse().join('-') : new Date().toISOString().split('T')[0];
            const senderName = inv.saticiUnvan || inv.aliciUnvanAdSoyad || inv.unvan || 'GİB Alış Fatura';
            const senderVkn = inv.saticiVergiNo || inv.aliciVergiNo || inv.vknTckn || '';
            const parseTrNumIn = (v) => {
              if (typeof v === 'number') return v;
              const s = String(v || '0').trim();
              if (s.includes(',') && s.includes('.')) return parseFloat(s.replace(/\./g, '').replace(',', '.')) || 0;
              if (s.includes(',')) return parseFloat(s.replace(',', '.')) || 0;
              return parseFloat(s) || 0;
            };
            const totalAmount = parseTrNumIn(inv.odenecek || inv.toplamTutar || inv.vergilerDahilToplamTutar || 0);
            const rawMatrahIn = parseTrNumIn(inv.malHizmetToplamTutari || inv.matrah || 0);
            const rawKdvIn = parseTrNumIn(inv.hesaplananKdv || inv.kdvTutari || 0);
            const calcMatrahIn = rawMatrahIn > 0 ? rawMatrahIn : (rawKdvIn > 0 ? Math.max(0, totalAmount - rawKdvIn) : Math.round((totalAmount / 1.20) * 100) / 100);
            const calcKdvIn = rawKdvIn > 0 ? rawKdvIn : Math.max(0, Math.round((totalAmount - calcMatrahIn) * 100) / 100);

            const invoiceData = {
              uuid,
              faturaNo: docNo || `GIB${Date.now()}`,
              faturaTarihi: issueDate,
              tedarikciAdi: senderName,
              tedarikciVkn: senderVkn,
              toplamTutar: totalAmount,
              kdvOrani: 20,
              kdvTutari: calcKdvIn,
              matrah: calcMatrahIn,
              faturaAciklama: isIsletme ? 'GİB İşletme Gideri (Alış Faturası)' : 'GİB e-Arşiv Alış Faturası'
            };

            const saved = await this._saveIncomingInvoice(companyId, invoiceData, isIsletme);
            if (saved) newInvoices.push(saved);
          }
        }
      } catch (err) {
        console.warn('[AutoInvoiceFetcher] GİB Gelen faturalar tarama hatası:', err.message);
      }
    }

    return { totalFound, newInvoices };
  }

  // --- Yardımcı: Faturanın Veritabanında Varlığını Kontrol Et ---
  async _isInvoiceExists(companyId, uuid, faturaNo, type = 'alis', partyVkn = '') {
    const table = type === 'satis' ? 'satis_faturalari' : 'alis_faturalari';
    const vknCol = type === 'satis' ? 'tc_vkn' : 'tedarikci_vkn';
    if (uuid) {
      const rs = await client.execute({
        sql: `SELECT id FROM ${table} WHERE company_id = ? AND gib_uuid = ? LIMIT 1`,
        args: [companyId, String(uuid).trim()]
      });
      if (rs.rows.length > 0) return true;
    }

    const cleanNo = String(faturaNo || '').trim();
    const cleanVkn = String(partyVkn || '').trim();
    if (cleanNo) {
      if (cleanVkn && cleanVkn !== '-') {
        const rs = await client.execute({
          sql: `SELECT id FROM ${table} WHERE company_id = ? AND LOWER(TRIM(fatura_no)) = LOWER(?) AND TRIM(${vknCol}) = ? LIMIT 1`,
          args: [companyId, cleanNo, cleanVkn]
        });
        if (rs.rows.length > 0) return true;
      } else {
        const rs = await client.execute({
          sql: `SELECT id FROM ${table} WHERE company_id = ? AND LOWER(TRIM(fatura_no)) = LOWER(?) LIMIT 1`,
          args: [companyId, cleanNo]
        });
        if (rs.rows.length > 0) return true;
      }
    }

    return false;
  }

  // --- Yardımcı: UBL Invoice Ayrıştırma (Tekil ublParser sarmalayıcısı) ---
  _extractUblInvoice(inv, uuid, defaultDocNo, xmlString, direction = 'incoming') {
    const wrapped = inv?.Invoice || inv?.CreditNote ? inv : { Invoice: inv };
    return parseUblDocument(wrapped, { direction, defaultDocNo, uuid });
  }

  async _matchExpenseCodeFromCompanyPlan(companyId, rawInvoiceText) {
    if (!rawInvoiceText) return null;
    const planRs = await client
      .execute({
        sql: "SELECT kod, ad FROM luca_hesap_plani WHERE company_id = ? AND (kod LIKE '770%' OR kod LIKE '760%' OR kod LIKE '740%') ORDER BY kod ASC",
        args: [companyId],
      })
      .catch(() => ({ rows: [] }));

    const allAccounts = (planRs.rows || [])
      .map((r) => ({
        kod: String(r.kod || '').trim(),
        ad: String(r.ad || '').trim(),
        adUpper: String(r.ad || '').toLocaleUpperCase('tr-TR').trim(),
      }))
      .filter((a) => a.kod && a.ad);

    if (allAccounts.length === 0) return null;

    // Yalnızca alt (yaprak) hesapları seç; üst grup hesaplarına atama yapma
    const leafAccounts = allAccounts.filter(
      (acc) => !allAccounts.some((other) => other.kod !== acc.kod && other.kod.startsWith(`${acc.kod}.`))
    );
    const pool = leafAccounts.length > 0 ? leafAccounts : allAccounts;

    const text = String(rawInvoiceText).toLocaleUpperCase('tr-TR');

    const semanticCategories = [
      {
        invoiceMatch: /OTEL|KONAKLAMA|HOTEL|ACCOMMODATION|ACCOMODATION|TURZ\.VE KON/,
        accountMatch: /KONAKLAMA|OTEL|SEYAHAT/,
      },
      {
        invoiceMatch: /YEMEK|LOKANTA|RESTORAN|RESTAURANT|CAFE|KAFE|YİYECEK|İÇECEK|FOOD|CATERING/,
        accountMatch: /GIDA|YİYECEK|YEMEK|TEMSİL|AĞIRLAMA/,
      },
      {
        invoiceMatch: /TELEKOM|TURKCELL|VODAFONE|TTNET|SUPERONLINE|TÜRKNET|NETGSM|HABERLEŞME|İLETİŞİM/,
        accountMatch: /HABERLEŞME|İNTERNET|TELEFON|İLETİŞİM/,
      },
      {
        invoiceMatch: /ELEKTRİK|AKTİF ENERJİ|ENERJİ PERAKENDE|ENERJİ SATIŞ|ENERJİSA|BOĞAZİÇİ ELEKTRİK|AYEDAŞ|BEDAŞ|GEDİZ/,
        accountMatch: /ELEKTRİK|ENERJİ/,
      },
      {
        invoiceMatch: /\bİSKİ\b|\bASKİ\b|\bİZSU\b|SU BEDELİ|SU FATURASI/,
        accountMatch: /\bSU GİDER|\bSU\b/,
      },
      {
        invoiceMatch: /DOĞALGAZ|DOGALGAZ|İGDAŞ|BAŞKENTGAZ|GAZ DAĞITIM/,
        accountMatch: /DOĞALGAZ|GAZ GİDER|ISINMA/,
      },
      {
        invoiceMatch: /AKARYAKIT|MOTORİN|BENZİN|KURŞUNSUZ|OPET|SHELL|PETROL OFİSİ|AYTEMİZ|TÜPRAŞ/,
        accountMatch: /AKARYAKIT|YAKIT/,
      },
      {
        invoiceMatch: /KARGO|NAKLİYE|LOJİSTİK|YURTİÇİ KARGO|ARAS KARGO|MNG KARGO|SÜRAT KARGO|DHL|UPS/,
        accountMatch: /KARGO|NAKLİYE/,
      },
      {
        invoiceMatch: /KIRTASİYE/,
        accountMatch: /KIRTASİYE/,
      },
      {
        invoiceMatch: /NOTER/,
        accountMatch: /NOTER/,
      },
      {
        invoiceMatch: /OTOPARK|İSPARK/,
        accountMatch: /OTOPARK/,
      },
      {
        invoiceMatch: /TEMİZLİK/,
        accountMatch: /TEMİZLİK/,
      },
      {
        invoiceMatch: /MALİ MÜŞAVİR|SMMM|YMM|HUKUK|AVUKAT/,
        accountMatch: /MÜŞAVİR|HUKUK|DANIŞMANLIK/,
      },
      {
        invoiceMatch: /KOMİSYON/,
        accountMatch: /KOMİSYON|PAZARLAMA|ÇEŞİTLİ GİDER|MÜTEFERRİK/,
      },
    ];

    for (const rule of semanticCategories) {
      if (rule.invoiceMatch.test(text)) {
        // Önce 770 alt hesaplarında ara, yoksa 760/740 içinde ara
        const found770 = pool.find((a) => a.kod.startsWith('770') && rule.accountMatch.test(a.adUpper));
        if (found770) return found770.kod;
        const foundAny = pool.find((a) => rule.accountMatch.test(a.adUpper));
        if (foundAny) return foundAny.kod;
        // Firmanın hesap planında bu gider türüne özel hesap yoksa YANLIŞ hesaba (ör. Elektrik) atma!
        return null;
      }
    }

    return null;
  }

  // --- Yardımcı: Alış (Gider) Faturasını Kaydet ---
  async _saveIncomingInvoice(companyId, data, isIsletme = false) {
    const id = uuidv4();
    const payable = Number(data.toplamTutar) || 0;

    // Tedarikçi Cari Kartını Bul veya Oluştur
    let cariId = null;
    let muhasebeKodu = null;
    if (data.tedarikciVkn && data.tedarikciVkn !== '-') {
      const cariRs = await client.execute({
        sql: 'SELECT id, muhasebe_kodu FROM cariler WHERE company_id = ? AND vkn_tckn = ? LIMIT 1',
        args: [companyId, data.tedarikciVkn]
      });
      if (cariRs.rows.length > 0) {
        cariId = cariRs.rows[0].id;
        if (cariRs.rows[0].muhasebe_kodu) muhasebeKodu = cariRs.rows[0].muhasebe_kodu;
      } else {
        cariId = uuidv4();
        await client.execute({
          sql: `INSERT INTO cariler (id, unvan, vkn_tckn, tip, olusturma_tarihi, company_id) 
                VALUES (?, ?, ?, 'tedarikci', ?, ?)`,
          args: [cariId, data.tedarikciAdi, data.tedarikciVkn, new Date().toISOString().split('T')[0], companyId]
        }).catch(err => console.warn('Cari oluşturulamadı:', err.message));
      }
    }

    // 1. Önce firmanın kayıtlı Yapay Zeka / Akıllı Öğrenme fatura kurallarını kontrol et
    if (!isIsletme && !muhasebeKodu) {
      const ruleRs = await client.execute({
        sql: "SELECT anahtar_kelime, muhasebe_kodu FROM yapay_zeka_kurallari WHERE company_id = ? AND kural_tipi = 'fatura'",
        args: [companyId]
      }).catch(() => ({ rows: [] }));
      const combinedLower = `${data.tedarikciAdi || ''} ${data.faturaAciklama || ''}`.toLocaleLowerCase('tr-TR');
      for (const r of ruleRs.rows || []) {
        const kw = String(r.anahtar_kelime || '').trim().toLocaleLowerCase('tr-TR');
        if (kw && combinedLower.includes(kw) && r.muhasebe_kodu) {
          muhasebeKodu = r.muhasebe_kodu;
          break;
        }
      }
    }

    // 2. Bilanço firması ise geçmiş alış faturalarından muhasebe kodu öğren
    if (!isIsletme && !muhasebeKodu && data.tedarikciVkn) {
      const pastAlis = await client.execute({
        sql: "SELECT muhasebe_kodu FROM alis_faturalari WHERE company_id = ? AND tedarikci_vkn = ? AND muhasebe_kodu IS NOT NULL AND muhasebe_kodu != '' ORDER BY id DESC LIMIT 1",
        args: [companyId, data.tedarikciVkn]
      });
      if (pastAlis.rows && pastAlis.rows.length > 0) {
        muhasebeKodu = pastAlis.rows[0].muhasebe_kodu;
      }
    }

    // 3. Sabit kod uydurmak yerine firmanın KENDİ Luca Hesap Planı'ndaki alt hesaplardan anlamsal eşleştirme yap
    if (!isIsletme && !muhasebeKodu) {
      muhasebeKodu = await this._matchExpenseCodeFromCompanyPlan(
        companyId,
        `${data.tedarikciAdi || ''} ${data.faturaAciklama || ''}`
      );
    }

    const desc = isIsletme
      ? `İşletme Gideri (${data.faturaNo}) - ${data.faturaAciklama || 'Alış'}`
      : `Otomatik Alış Faturası (${data.faturaNo})`;

    // Alış Faturalarına Ekle
    const oivVal = Number(data.oivTutari) || 0;
    const kdvVal = Number(data.kdvTutari) || 0;
    const kdvOranVal = data.kdvOrani !== undefined && data.kdvOrani !== null ? Number(data.kdvOrani) : (kdvVal > 0 ? 20 : 0);
    const tevkifatOranVal = String(data.tevkifatOrani || '0');
    const tevkifatVal = Number(data.tevkifatTutari) || 0;
    const stopajOranVal = String(data.stopajOrani || '0');
    const stopajVal = Number(data.stopajTutari) || 0;
    const matrahVal = Number(data.matrah) || Math.max(0, Math.round((payable + tevkifatVal + stopajVal - kdvVal - oivVal) * 100) / 100);
    const kdv1Val = Number(data.kdv1) || (kdvOranVal === 1 ? kdvVal : 0);
    const kdv10Val = Number(data.kdv10) || (kdvOranVal === 10 || kdvOranVal === 8 ? kdvVal : 0);
    const kdv20Val = Number(data.kdv20) || (kdvOranVal === 20 || kdvOranVal === 18 ? kdvVal : 0);
    const faturaTipiVal = data.faturaTipi || (data.isIade ? 'IADE' : 'SATIS');
    const isIadeInv = Boolean(data.isIade || faturaTipiVal === 'IADE');
    const paraBirimiVal = data.paraBirimi || data.currencyCode || 'TRY';
    const dovizKuruVal = Number(data.dovizKuru) || 1;
    const dovizTutariVal = data.dovizTutari !== undefined && data.dovizTutari !== null ? Number(data.dovizTutari) : null;

    await client.execute({
      sql: `INSERT INTO alis_faturalari 
        (id, fatura_no, fatura_tarihi, tedarikci_adi, tedarikci_vkn, mal_hizmet_adi, 
         toplam_tutar, kdv_orani, kdv_tutari, matrah, tevkifat_orani, tevkifat_tutari, 
         stopaj_orani, stopaj_tutari, muhasebe_kodu, karsi_hesap_kodu, pdf_dosya, pdf_dosya_adi, 
         odeme_tarihi, odeme_durumu, odenen_tutar, kalan_tutar, cari_id, vade_tarihi, 
         aciklama, olusturma_tarihi, company_id, gib_uuid, kdv1, kdv10, kdv20, oiv_tutari,
         otv_tutari, konaklama_vergisi, vergi_detay_json, fatura_tipi, para_birimi, doviz_kuru, doviz_tutari) 
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, null, ?, ?, null, 'odenmedi', 0, ?, ?, null, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        id,
        data.faturaNo,
        data.faturaTarihi,
        data.tedarikciAdi,
        data.tedarikciVkn,
        data.faturaAciklama,
        payable,
        kdvOranVal,
        kdvVal,
        matrahVal,
        tevkifatOranVal,
        tevkifatVal,
        stopajOranVal,
        stopajVal,
        muhasebeKodu,
        data.pdfDosya || null,
        data.pdfDosyaAdi || null,
        payable,
        cariId,
        desc,
        new Date().toISOString().split('T')[0],
        companyId,
        data.uuid,
        kdv1Val,
        kdv10Val,
        kdv20Val,
        oivVal,
        Number(data.otvTutari) || 0,
        Number(data.konaklamaVergisi) || 0,
        data.vergiDetayJson || null,
        faturaTipiVal,
        paraBirimiVal,
        dovizKuruVal,
        dovizTutariVal
      ]
    });

    // Cari Deftere Ekle (İade faturası ise yönü ters: 'alis_iade')
    if (cariId) {
      const chId = 'ch_' + Date.now().toString() + Math.random().toString(36).substr(2, 4);
      const islemTuru = isIadeInv ? 'alis_iade' : 'alis_faturasi';
      await client.execute({
        sql: `INSERT INTO cari_hareketler (id, company_id, cari_id, tarih, islem_turu, tutar, aciklama, bagli_fatura_id, olusturma_tarihi, doviz_turu, doviz_tutar, doviz_kuru)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          chId,
          companyId,
          cariId,
          data.faturaTarihi,
          islemTuru,
          payable,
          `${data.faturaNo} nolu ${isIadeInv ? 'alış iade' : (isIsletme ? 'işletme gider' : 'alış')} faturası`,
          id,
          new Date().toISOString().split('T')[0],
          paraBirimiVal !== 'TRY' ? paraBirimiVal : null,
          dovizTutariVal,
          paraBirimiVal !== 'TRY' ? dovizKuruVal : null
        ]
      }).catch(err => console.warn('Cari hareket eklenemedi:', err.message));
    }

    // Stok Hareketi (Bilanço Stok Hesapları İçin — Alış İade ise CIKIS olur)
    if (!isIsletme && stockSyncService.isStockAccount(muhasebeKodu) && data.items && data.items.length > 0) {
      await stockSyncService.syncInvoiceStockMovements(companyId, {
        faturaId: id,
        faturaTipi: 'alis',
        isIade: isIadeInv,
        items: data.items,
        faturaNo: data.faturaNo,
        faturaTarihi: data.faturaTarihi,
        muhasebeKodu,
        paraBirimi: paraBirimiVal,
        dovizKuru: dovizKuruVal,
        otvTutari: Number(data.otvTutari) || 0
      }).catch(err => console.warn('[AutoInvoiceFetcher] Otomatik stok hareketi uyarısı:', err.message));
    }

    // Otomatik Satış Faturası Stok & FIFO Maliyet Senkronizasyonu (Bilanço / Stok takibi için)
    if (!isIsletme && Array.isArray(data.items) && data.items.length > 0) {
      await stockSyncService.syncInvoiceStockMovements(companyId, {
        faturaId: id,
        faturaTipi: 'satis',
        isIade: isIadeInv,
        items: data.items,
        faturaNo: data.faturaNo,
        faturaTarihi: data.faturaTarihi,
        paraBirimi: paraBirimiVal,
        dovizKuru: dovizKuruVal
      }).catch(err => console.warn('[AutoInvoiceFetcher] Otomatik satış stok hareketi uyarısı:', err.message));
    }

    return {
      id,
      faturaNo: data.faturaNo,
      tedarikciAdi: data.tedarikciAdi,
      tutar: payable,
      tarih: data.faturaTarihi,
      tip: 'alis',
      isIsletme
    };
  }

  // --- Yardımcı: Satış (Gelir) Faturasını Kaydet ---
  async _saveOutgoingInvoice(companyId, data, isIsletme = false) {
    const id = uuidv4();
    const payable = Number(data.toplamTutar) || 0;

    // Müşteri Cari Kartını Bul veya Oluştur
    let cariId = null;
    let muhasebeKodu = null;
    if (data.aliciVkn && data.aliciVkn !== '-') {
      const cariRs = await client.execute({
        sql: 'SELECT id, muhasebe_kodu FROM cariler WHERE company_id = ? AND vkn_tckn = ? LIMIT 1',
        args: [companyId, data.aliciVkn]
      });
      if (cariRs.rows.length > 0) {
        cariId = cariRs.rows[0].id;
        if (cariRs.rows[0].muhasebe_kodu) muhasebeKodu = cariRs.rows[0].muhasebe_kodu;
      } else {
        cariId = uuidv4();
        await client.execute({
          sql: `INSERT INTO cariler (id, unvan, vkn_tckn, tip, olusturma_tarihi, company_id) 
                VALUES (?, ?, ?, 'musteri', ?, ?)`,
          args: [cariId, data.aliciAdi, data.aliciVkn, new Date().toISOString().split('T')[0], companyId]
        }).catch(err => console.warn('Müşteri cari oluşturulamadı:', err.message));
      }
    }

    if (!isIsletme && !muhasebeKodu) {
      muhasebeKodu = '600.01.020';
    }

    const desc = isIsletme
      ? `İşletme Geliri (${data.faturaNo}) - ${data.faturaAciklama || 'Satış'}`
      : (data.faturaAciklama && data.faturaAciklama !== 'Satış Faturası'
          ? `${data.faturaAciklama} (${data.faturaNo})`
          : `Otomatik Satış Faturası (${data.faturaNo})`);
    const customerAddress = data.customer?.address || data.aliciAdres || null;

    const kdvVal = Number(data.kdvTutari) || 0;
    const kdvOranVal = data.kdvOrani !== undefined && data.kdvOrani !== null ? Number(data.kdvOrani) : (kdvVal > 0 ? 20 : 0);
    const tevkifatOranVal = String(data.tevkifatOrani || '0');
    const tevkifatVal = Number(data.tevkifatTutari) || 0;
    const stopajOranVal = String(data.stopajOrani || '0');
    const stopajVal = Number(data.stopajTutari) || 0;
    const oivVal = Number(data.oivTutari) || 0;
    const matrahVal = Number(data.matrah) || Math.max(0, Math.round((payable + tevkifatVal + stopajVal - kdvVal - oivVal) * 100) / 100);
    const kdv1Val = Number(data.kdv1) || (kdvOranVal === 1 ? kdvVal : 0);
    const kdv10Val = Number(data.kdv10) || (kdvOranVal === 10 || kdvOranVal === 8 ? kdvVal : 0);
    const kdv20Val = Number(data.kdv20) || (kdvOranVal === 20 || kdvOranVal === 18 ? kdvVal : 0);
    const faturaTipiVal = data.faturaTipi || (data.isIade ? 'IADE' : 'SATIS');
    const isIadeInv = Boolean(data.isIade || faturaTipiVal === 'IADE');
    const paraBirimiVal = data.paraBirimi || data.currencyCode || 'TRY';
    const dovizKuruVal = Number(data.dovizKuru) || 1;
    const dovizTutariVal = data.dovizTutari !== undefined && data.dovizTutari !== null ? Number(data.dovizTutari) : null;

    if (!isIsletme && isIadeInv && muhasebeKodu === '600.01.020') {
      muhasebeKodu = '610.01.020';
    }

    // Satış Faturalarına Ekle
    await client.execute({
      sql: `INSERT INTO satis_faturalari 
        (id, fatura_no, fatura_tarihi, ad, tc_vkn, adres,
         alinan_ucret, kdv_orani, kdv_tutari, matrah, tevkifat_orani, tevkifat_tutari, 
         stopaj_orani, stopaj_tutari, muhasebe_kodu, pdf_dosya, pdf_dosya_adi, 
         odeme_tarihi, odeme_durumu, odenen_tutar, kalan_tutar, cari_id, vade_tarihi, 
         aciklama, olusturma_tarihi, company_id, gib_uuid,
         kdv1, kdv10, kdv20, oiv_tutari, otv_tutari, konaklama_vergisi, vergi_detay_json,
         fatura_tipi, para_birimi, doviz_kuru, doviz_tutari) 
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, null, null, null, 'odenmedi', 0, ?, ?, null, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        id,
        data.faturaNo,
        data.faturaTarihi,
        data.aliciAdi,
        data.aliciVkn,
        customerAddress,
        payable,
        kdvOranVal,
        kdvVal,
        matrahVal,
        tevkifatOranVal,
        tevkifatVal,
        stopajOranVal,
        stopajVal,
        muhasebeKodu,
        payable,
        cariId,
        desc,
        new Date().toISOString().split('T')[0],
        companyId,
        data.uuid,
        kdv1Val,
        kdv10Val,
        kdv20Val,
        oivVal,
        Number(data.otvTutari) || 0,
        Number(data.konaklamaVergisi) || 0,
        data.vergiDetayJson || null,
        faturaTipiVal,
        paraBirimiVal,
        dovizKuruVal,
        dovizTutariVal
      ]
    });

    // Cari Deftere Ekle (Satış İade ise 'satis_iade')
    if (cariId) {
      const chId = 'ch_' + Date.now().toString() + Math.random().toString(36).substr(2, 4);
      const islemTuru = isIadeInv ? 'satis_iade' : 'satis_faturasi';
      await client.execute({
        sql: `INSERT INTO cari_hareketler (id, company_id, cari_id, tarih, islem_turu, tutar, aciklama, bagli_fatura_id, olusturma_tarihi, doviz_turu, doviz_tutar, doviz_kuru)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          chId,
          companyId,
          cariId,
          data.faturaTarihi,
          islemTuru,
          payable,
          `${data.faturaNo} nolu ${isIadeInv ? 'satış iade' : (isIsletme ? 'işletme gelir' : 'satış')} faturası`,
          id,
          new Date().toISOString().split('T')[0],
          paraBirimiVal !== 'TRY' ? paraBirimiVal : null,
          dovizTutariVal,
          paraBirimiVal !== 'TRY' ? dovizKuruVal : null
        ]
      }).catch(err => console.warn('Cari hareket eklenemedi:', err.message));
    }

    // Otomatik Satış Faturası Stok & FIFO Maliyet Senkronizasyonu (Bilanço / Stok takibi için)
    if (!isIsletme && Array.isArray(data.items) && data.items.length > 0) {
      await stockSyncService.syncInvoiceStockMovements(companyId, {
        faturaId: id,
        faturaTipi: 'satis',
        isIade: isIadeInv,
        items: data.items,
        faturaNo: data.faturaNo,
        faturaTarihi: data.faturaTarihi,
        paraBirimi: paraBirimiVal,
        dovizKuru: dovizKuruVal
      }).catch(err => console.warn('[AutoInvoiceFetcher] Otomatik satış stok hareketi uyarısı:', err.message));
    }

    return {
      id,
      faturaNo: data.faturaNo,
      aliciAdi: data.aliciAdi,
      tutar: payable,
      tarih: data.faturaTarihi,
      tip: 'satis',
      isIsletme
    };
  }

  // --- Telegram Bildirimi Hazırla ve Gönder ---
  async _sendTelegramNotification(companyId, newInvoices, provider, isIsletme = false) {
    try {
      if (!telegramBotService.isRunning || Number(telegramBotService.companyId) !== Number(companyId)) {
        return;
      }
      const compRs = await client.execute({
        sql: 'SELECT name FROM companies WHERE id = ?',
        args: [companyId]
      });
      const compName = compRs.rows[0]?.name || 'Şirketiniz';

      const alisList = newInvoices.filter(i => i.tip !== 'satis');
      const satisList = newInvoices.filter(i => i.tip === 'satis');

      let msg = `🔔 *Yeni e-Fatura Entegrasyon Bildirimi!*\n`;
      msg += `🏢 *Firma:* ${compName} _(${isIsletme ? 'İşletme Defteri' : 'Bilanço'})_\n`;
      msg += `🔌 *Entegratör:* ${provider.toUpperCase()}\n`;
      msg += `📥 *Toplam:* ${newInvoices.length} yeni fatura aktarıldı\n`;
      if (alisList.length > 0) msg += `   🔹 Alış / Gider: ${alisList.length} adet\n`;
      if (satisList.length > 0) msg += `   🔸 Satış / Gelir: ${satisList.length} adet\n\n`;

      newInvoices.slice(0, 6).forEach((inv, index) => {
        const isSatis = inv.tip === 'satis';
        const partner = isSatis ? inv.aliciAdi : inv.tedarikciAdi;
        const icon = isSatis ? '📤 [Satış/Gelir]' : '📥 [Alış/Gider]';
        msg += `*${index + 1}. ${icon} ${partner}*\n`;
        msg += `   📄 No: \`${inv.faturaNo}\`\n`;
        msg += `   💰 Tutar: *${Number(inv.tutar).toLocaleString('tr-TR', { minimumFractionDigits: 2 })} ₺*\n`;
        msg += `   📅 Tarih: ${inv.tarih}\n\n`;
      });

      if (newInvoices.length > 6) {
        msg += `_...ve ${newInvoices.length - 6} adet daha belge._\n\n`;
      }

      msg += isIsletme
        ? `✅ Faturalar İşletme Defteri Gelir & Gider listelerine eklenmiş, Luca Hızlı Fiş için hazır hale getirilmiştir.`
        : `✅ Faturalar Alış ve Satış listelerinize eklenmiş ve carilerine işlenmiştir.`;

      await telegramBotService.broadcast(msg);
    } catch (e) {
      console.warn('[AutoInvoiceFetcher] Telegram bildirim hatası:', e.message);
    }
  }

  // --- Periyodik Arka Plan Zamanlayıcı ---
  startScheduler() {
    if (this.schedulerTimer) return;
    console.log('[AutoInvoiceFetcher] Zamanlayıcı başlatıldı (60 saniyelik periyot).');

    this.schedulerTimer = setInterval(async () => {
      try {
        const rs = await client.execute(`
          SELECT company_id, setting_value 
          FROM company_settings 
          WHERE setting_key = 'auto_sync_enabled' AND setting_value = 'true'
        `);

        for (const row of rs.rows) {
          const companyId = row.company_id;
          const settings = await this.getCompanySettings(companyId);
          const intervalMins = parseInt(settings.auto_sync_interval_mins || '60', 10);
          const lastRun = settings.auto_sync_last_run ? new Date(settings.auto_sync_last_run).getTime() : 0;
          const now = Date.now();

          if (now - lastRun >= intervalMins * 60 * 1000) {
            console.log(`[AutoInvoiceFetcher] Zamanlanmış tarama tetikleniyor: Company ${companyId}`);
            this.scanCompany(companyId, 'scheduler').catch(err => {
              console.error(`[AutoInvoiceFetcher] Scheduler hatası (${companyId}):`, err.message);
            });
          }
        }
      } catch (err) {
        console.warn('[AutoInvoiceFetcher] Scheduler döngü hatası:', err.message);
      }
    }, 60 * 1000);
  }

  stopScheduler() {
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
      console.log('[AutoInvoiceFetcher] Zamanlayıcı durduruldu.');
    }
  }
}

export const autoInvoiceFetcher = new AutoInvoiceFetcherService();
