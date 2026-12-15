import { client } from '../db.js';
import { v4 as uuidv4 } from 'uuid';
import { saveBase64File } from './fileStorage.js';
import { evrenClient } from './evrenClient.js';

/**
 * Telegram Bot Service
 * Fiş & Fatura fotoğraflarını Telegram üzerinden alıp
 * yapay zeka (Gemini / NVIDIA NIM) ile işleyerek muhasebe sistemine aktarır.
 */
class TelegramBotService {
  constructor() {
    this.isRunning = false;
    this.botInfo = null;
    this.token = null;
    this.companyId = null;
    this.allowedChatIds = [];
    this.targetMode = 'alis_faturasi'; // 'alis_faturasi' | 'personel_masraf'
    this.logs = [];
    this.lastError = null;
    this.abortController = null;
    this.pollingPromise = null;
    this.queue = [];
    this.isProcessingQueue = false;
  }

  addLog(type, message) {
    const entry = {
      id: Date.now().toString() + Math.random().toString(36).substr(2, 4),
      timestamp: new Date().toISOString(),
      type, // 'info' | 'success' | 'warn' | 'error'
      message
    };
    this.logs.unshift(entry);
    if (this.logs.length > 50) this.logs.pop();
    console.log(`[TelegramBot][${type.toUpperCase()}] ${message}`);
  }

  async testToken(token) {
    if (!token) throw new Error('Token boş olamaz.');
    const res = await fetch(`https://api.telegram.org/bot${token}/getMe`);
    const data = await res.json();
    if (!data.ok) {
      throw new Error(data.description || 'Telegram token geçersiz.');
    }
    return data.result;
  }

  async sendMessage(chatId, text, extra = {}) {
    if (!this.token) return;
    try {
      const res = await fetch(`https://api.telegram.org/bot${this.token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text,
          parse_mode: 'Markdown',
          ...extra
        })
      });
      return await res.json();
    } catch (e) {
      console.error('[TelegramBot] Mesaj gönderme hatası:', e.message);
    }
  }

  async broadcast(text, extra = {}) {
    if (!this.token) return;
    const targets = Array.isArray(this.allowedChatIds) && this.allowedChatIds.length > 0 ? this.allowedChatIds : [];
    for (const chatId of targets) {
      await this.sendMessage(chatId, text, extra).catch(e => console.warn('[TelegramBot] Broadcast failed for', chatId, e.message));
    }
  }

  async editMessageText(chatId, messageId, text, extra = {}) {
    if (!this.token) return;
    try {
      const res = await fetch(`https://api.telegram.org/bot${this.token}/editMessageText`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          message_id: messageId,
          text,
          parse_mode: 'Markdown',
          ...extra
        })
      });
      return await res.json();
    } catch (e) {
      console.error('[TelegramBot] Mesaj düzenleme hatası:', e.message);
    }
  }

  async setMessageReaction(chatId, messageId, emoji = '👍') {
    if (!this.token || !messageId) return;
    try {
      const res = await fetch(`https://api.telegram.org/bot${this.token}/setMessageReaction`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          message_id: messageId,
          reaction: [{ type: 'emoji', emoji }]
        })
      });
      return await res.json();
    } catch (e) {
      console.warn('[TelegramBot] Reaction eklenemedi:', e.message);
    }
  }

  async getFileBuffer(fileId) {
    // 1. File path al
    const res = await fetch(`https://api.telegram.org/bot${this.token}/getFile?file_id=${fileId}`);
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Telegram dosya bilgisi alınamadı (HTTP ${res.status}): ${errText}`);
    }
    const data = await res.json();
    if (!data.ok || !data.result?.file_path) {
      throw new Error(data.description || 'Dosya bilgisi alınamadı.');
    }

    const filePath = data.result.file_path;
    const downloadUrl = `https://api.telegram.org/file/bot${this.token}/${filePath}`;

    // 2. İndir
    const fileRes = await fetch(downloadUrl);
    if (!fileRes.ok) throw new Error('Dosya indirilemedi: ' + fileRes.statusText);

    const arrayBuffer = await fileRes.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    const mimeType = filePath.endsWith('.png') ? 'image/png' : filePath.endsWith('.pdf') ? 'application/pdf' : 'image/jpeg';

    return { buffer, mimeType, filePath };
  }

  async start(companyId, token, options = {}) {
    if (this.isRunning) {
      await this.stop();
    }

    this.token = token.trim();
    this.companyId = companyId;
    this.allowedChatIds = options.allowedChatIds || [];
    this.targetMode = options.targetMode || 'alis_faturasi';
    this.lastError = null;

    try {
      const info = await this.testToken(this.token);
      this.botInfo = info;
      this.isRunning = true;
      this.abortController = new AbortController();
      this.addLog('success', `Bot başlatıldı: @${info.username} (${info.first_name})`);

      // Polling döngüsünü arka planda başlat
      this.pollingPromise = this._pollLoop();
      return { success: true, botInfo: this.botInfo };
    } catch (err) {
      this.isRunning = false;
      this.lastError = err.message;
      this.addLog('error', `Bot başlatılamadı: ${err.message}`);
      throw err;
    }
  }

  async stop() {
    if (!this.isRunning) return { success: true, message: 'Bot zaten çalışmıyor.' };
    this.isRunning = false;
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    this.addLog('info', 'Bot durduruldu.');
    return { success: true };
  }

  getStatus() {
    return {
      isRunning: this.isRunning,
      botInfo: this.botInfo,
      targetMode: this.targetMode,
      allowedChatIds: this.allowedChatIds,
      lastError: this.lastError,
      logs: this.logs.slice(0, 30)
    };
  }

  async _pollLoop() {
    let offset = 0;
    while (this.isRunning) {
      try {
        const signal = this.abortController?.signal;
        const res = await fetch(`https://api.telegram.org/bot${this.token}/getUpdates?offset=${offset}&timeout=25`, {
          signal
        });

        if (!res.ok) {
          throw new Error(`Telegram API HTTP ${res.status}`);
        }

        const data = await res.json();
        if (!data.ok) {
          throw new Error(data.description || 'Updates alınamadı');
        }

        const updates = data.result || [];
        for (const update of updates) {
          offset = update.update_id + 1;
          await this._handleUpdate(update).catch(err => {
            console.error('[TelegramBot] Update işleme hatası:', err);
          });
        }
      } catch (err) {
        if (!this.isRunning) break;
        if (err.name === 'AbortError') break;
        console.warn('[TelegramBot] Polling döngüsü hatası:', err.message);
        this.addLog('warn', `Bağlantı kesildi, 3 sn sonra tekrar deneniyor: ${err.message}`);
        await new Promise(r => setTimeout(r, 3000));
      }
    }
  }

  async _handleUpdate(update) {
    const message = update.message;
    if (!message) return;

    const chatId = message.chat?.id;
    const fromUser = message.from?.username ? `@${message.from.username}` : (message.from?.first_name || 'Bilinmeyen');
    const text = message.text?.trim() || message.caption?.trim() || '';

    // Yetki kontrolü (Eğer allowedChatIds tanımlı ise)
    if (this.allowedChatIds && this.allowedChatIds.length > 0) {
      const strChatId = String(chatId);
      const isAllowed = this.allowedChatIds.some(id => String(id).trim() === strChatId);
      if (!isAllowed) {
        this.addLog('warn', `Yetkisiz erişim denemesi: Chat ID ${chatId} (${fromUser})`);
        await this.sendMessage(chatId, `⛔ *Yetkisiz Erişim*\n\nBu bot şirket içi kullanım içindir.\nChat ID'niz: \`${chatId}\`\nLütfen yöneticinizden bu ID'yi yetkili listesine eklemesini isteyin.`);
        return;
      }
    }

    // Komutlar
    if (text.startsWith('/start')) {
      const welcomeMsg =
        `👋 *Merhaba ${fromUser}!*

Ben *Fatura Takip v2* Akıllı Fiş ve Fatura Asistanıyım. 🧾⚡

📸 *Nasıl Kullanılır?*
1. Harcama fişinizin veya faturanızın fotoğrafını doğrudan bana gönderin.
2. Yapay zeka saniyeler içinde fişi okuyup;
   • Firma Adı
   • Fiş Tarihi & No
   • Tutar & KDV oranını
   ayrıştırarak muhasebe sisteminize otomatik kaydeder!

⚙️ *Bilgileriniz:*
• Chat ID: \`${chatId}\`
• Durum: *Aktif & Dinleniyor*`;
      await this.sendMessage(chatId, welcomeMsg);
      return;
    }

    if (text.startsWith('/chatid')) {
      await this.sendMessage(chatId, `🆔 Sizin Chat ID'niz: \`${chatId}\``);
      return;
    }

    if (text.startsWith('/durum')) {
      try {
        const countRs = await client.execute({
          sql: "SELECT COUNT(*) as cnt, COALESCE(SUM(toplam_tutar), 0) as total FROM alis_faturalari WHERE company_id = ? AND odeme_dekontu_adi = 'telegram_bot'",
          args: [this.companyId]
        });
        const cnt = countRs.rows[0]?.cnt || 0;
        const total = parseFloat(countRs.rows[0]?.total || 0).toLocaleString('tr-TR', { minimumFractionDigits: 2 });
        await this.sendMessage(chatId, `📊 *Telegram Bot İstatistikleri*\n\n🤖 Bot ile kaydedilen fişler:\n• Toplam Adet: *${cnt}* adet\n• Toplam Tutar: *${total} ₺*`);
      } catch (e) {
        await this.sendMessage(chatId, `📊 Bot aktif ve hazır durumdadır.`);
      }
      return;
    }

    // Fotoğraf veya Görsel Belge Kontrolü
    const hasPhoto = message.photo && message.photo.length > 0;
    const hasDoc = message.document && (message.document.mime_type?.startsWith('image/') || message.document.mime_type === 'application/pdf');

    if (!hasPhoto && !hasDoc) {
      if (text && !text.startsWith('/')) {
        await this.sendMessage(chatId, `💡 *İpucu:* Lütfen okutmak istediğiniz fiş veya faturanın *fotoğrafını* gönderin.`, { reply_to_message_id: message.message_id });
      }
      return;
    }

    // En yüksek çözünürlüklü fotoğrafı veya belgeyi al
    let fileId;
    if (hasPhoto) {
      fileId = message.photo[message.photo.length - 1].file_id;
    } else {
      fileId = message.document.file_id;
    }

    const task = {
      chatId,
      messageId: message.message_id,
      fileId,
      fromUser
    };

    this.queue.push(task);
    const queuePos = this.queue.length;

    this.addLog('info', `Yeni fiş kuyruğa eklendi: Chat ${chatId} (${fromUser}), Kuyruk boyutu: ${queuePos}`);

    // Eğer arka planda işlem yapılıyorsa veya sırada başka fişler varsa kullanıcıyı bilgilendir
    if (this.isProcessingQueue || queuePos > 1) {
      await this.sendMessage(
        chatId,
        `📥 *Fiş işlem sırasına alındı!* (Kuyruktaki Sıranız: #${queuePos})`,
        { reply_to_message_id: message.message_id }
      );
    }

    // Kuyruk çalışmıyorsa başlat
    this._processQueue();
  }

  async _processQueue() {
    if (this.isProcessingQueue) return;
    this.isProcessingQueue = true;

    while (this.queue.length > 0) {
      const currentTask = this.queue.shift();
      try {
        await this._processReceiptTask(currentTask);
      } catch (err) {
        console.error('[TelegramBot] Kuyruk işleme hatası:', err);
      }
    }

    this.isProcessingQueue = false;
  }

  async _processReceiptTask({ chatId, messageId, fileId, fromUser }) {
    // Bekleme bildirimi gönder (doğrudan o fotoğrafa yanıt olarak)
    const waitMsg = await this.sendMessage(
      chatId,
      `⏳ *Fiş görseli inceleniyor...* Yapay zeka taranıyor, lütfen bekleyin.`,
      { reply_to_message_id: messageId }
    );
    const waitMsgId = waitMsg?.result?.message_id;

    try {
      const { buffer, mimeType } = await this.getFileBuffer(fileId);
      const base64Data = buffer.toString('base64');

      // AI ile Analiz Et
      const aiResult = await this._analyzeReceiptWithAI(base64Data, mimeType);

      if (aiResult.hata || !aiResult.faturalar || aiResult.faturalar.length === 0) {
        const errMsg = aiResult.hata || 'Görselden fatura veya fiş bilgisi okunamadı. Lütfen fişin düzgün, net ve ışıklı bir ortamda çekildiğinden emin olun.';
        this.addLog('warn', `Fiş okunamadı: ${errMsg}`);

        // Hatalı/okunamayan görsele 👎 işareti koy
        await this.setMessageReaction(chatId, messageId, '👎');

        if (waitMsgId) {
          await this.editMessageText(chatId, waitMsgId, `⚠️ *Fiş Okunamadı!*\n\n${errMsg}\n\nLütfen tekrar deneyiniz.`);
        } else {
          await this.sendMessage(chatId, `⚠️ *Fiş Okunamadı!*\n\n${errMsg}`, { reply_to_message_id: messageId });
        }
        return;
      }

      // Başarılı: Fişleri Veritabanına Kaydet (Tek fiş = Tek kayıt + Çoklu KDV kdv1/10/20 standardı)
      const consolidatedList = this._consolidateInvoicesByKdv(aiResult.faturalar);
      const savedList = [];
      let skippedDuplicates = 0;
      for (const item of consolidatedList) {
        const saved = await this._saveInvoiceToDatabase(item, base64Data, fromUser);
        if (saved?.duplicate) {
          skippedDuplicates++;
        } else if (saved) {
          savedList.push(saved);
        }
      }

      if (savedList.length === 0 && skippedDuplicates > 0) {
        await this.setMessageReaction(chatId, messageId, '👍');
        const dupMsg = `ℹ️ *Mükerrer Fiş / Fatura Tespit Edildi*\n\nGönderdiğiniz görseldeki belge sistemde zaten kayıtlı olduğu için mükerrer kayıt oluşturulmadı.`;
        if (waitMsgId) await this.editMessageText(chatId, waitMsgId, dupMsg);
        else await this.sendMessage(chatId, dupMsg, { reply_to_message_id: messageId });
        return;
      }

      // 🎯 GÖRSELE İŞARET KOY: Telegram'da kullanıcı fotoğrafının üzerine 👍 tepkisi ekle!
      await this.setMessageReaction(chatId, messageId, '👍');

      // Telegram kullanıcıya güzel bir özet dön (o fotoğrafa bağlı olarak)
      const first = savedList[0];
      const countNote = savedList.length > 1 ? `\n📑 *Toplam Belge:* ${savedList.length} ayrı fiş/fatura kaydedildi.` : '';
      const kdvLabel = first.kdvLabel || `%${first.kdvOrani || 0}`;
      const summaryText =
        `✅ *Fiş Başarıyla Sisteme Kaydedildi!* 🧾

🏢 *Satıcı / Firma:* ${first.tedarikciAdi || 'Bilinmiyor'}
🧾 *Belge / Fiş No:* \`${first.faturaNo || 'YOK'}\`
📅 *Tarih:* ${first.faturaTarihi || new Date().toISOString().split('T')[0]}
💰 *Toplam Tutar:* *${parseFloat(first.toplamTutar || 0).toLocaleString('tr-TR', { minimumFractionDigits: 2 })} ₺*
📊 *KDV:* ${kdvLabel} (${parseFloat(first.kdvTutari || 0).toLocaleString('tr-TR', { minimumFractionDigits: 2 })} ₺)
🏷️ *Gider Türü:* ${first.malHizmetAdi || 'Genel Harcama'}${countNote}
${first.plate ? `🚗 *Plaka:* \`${first.plate}\`\n` : ''}${first.odemeSekli ? `💳 *Ödeme:* ${first.odemeSekli}\n` : ''}
📂 *Durum:* Alış Faturaları modülüne eklendi.`;

      this.addLog('success', `Fiş kaydedildi: ${first.tedarikciAdi} - ${first.toplamTutar} TL (${fromUser})`);

      if (waitMsgId) {
        await this.editMessageText(chatId, waitMsgId, summaryText);
      } else {
        await this.sendMessage(chatId, summaryText, { reply_to_message_id: messageId });
      }

    } catch (err) {
      console.error('[TelegramBot] Evrak işleme hatası:', err);
      this.addLog('error', `Evrak işlenirken hata: ${err.message}`);
      await this.setMessageReaction(chatId, messageId, '👎');
      if (waitMsgId) {
        await this.editMessageText(chatId, waitMsgId, `❌ *İşlem Hatası:*\n${err.message}`);
      } else {
        await this.sendMessage(chatId, `❌ *İşlem Hatası:*\n${err.message}`, { reply_to_message_id: messageId });
      }
    }
  }

  async _analyzeReceiptWithAI(base64Data, mimeType) {
    const compId = this.companyId || 1;
    // Yalnızca botun bağlı olduğu şirketin kendi AI ayarlarını tek sorguda çek (şirketler arası anahtar sızıntısını önle)
    const aiSettingsRs = await client.execute({
      sql: `SELECT setting_key, setting_value FROM company_settings
            WHERE company_id = ? AND setting_key IN (
              'ai_provider','openai_api_key','openai_model','xai_api_key','xai_model',
              'nvidia_api_key','nvidia_model','gemini_api_key','gemini_model','evren_api_key','evren_model'
            )`,
      args: [compId]
    }).catch(() => ({ rows: [] }));
    const cfg = {};
    for (const r of aiSettingsRs.rows || []) {
      if (r.setting_value) cfg[r.setting_key] = r.setting_value;
    }

    let activeProvider = cfg.ai_provider || 'openai';
    const openaiApiKey = cfg.openai_api_key || process.env.OPENAI_API_KEY || '';
    const openaiModel = cfg.openai_model || 'gpt-4o-mini';
    const xaiApiKey = cfg.xai_api_key || process.env.XAI_API_KEY || '';
    const xaiModel = cfg.xai_model || 'grok-2-vision-1212';
    const nvidiaApiKey = cfg.nvidia_api_key || process.env.NVIDIA_API_KEY || '';
    const nvidiaModel = cfg.nvidia_model || 'stepfun-ai/step-5-preview';
    const geminiApiKey = cfg.gemini_api_key || process.env.VITE_GEMINI_API_KEY || process.env.GEMINI_API_KEY || '';
    const geminiModel = cfg.gemini_model || 'gemini-2.5-flash';
    const evrenApiKey = cfg.evren_api_key || process.env.EVREN_API_KEY || '';
    const evrenModel = cfg.evren_model || 'dots-ocr';

    if (activeProvider === 'evren' && !evrenApiKey) {
      if (openaiApiKey) activeProvider = 'openai';
      else if (xaiApiKey) activeProvider = 'grok';
      else if (geminiApiKey) activeProvider = 'gemini';
      else if (nvidiaApiKey) activeProvider = 'nvidia';
    } else if ((activeProvider === 'grok' || activeProvider === 'xai') && !xaiApiKey) {
      if (openaiApiKey) activeProvider = 'openai';
      else if (evrenApiKey) activeProvider = 'evren';
      else if (geminiApiKey) activeProvider = 'gemini';
      else if (nvidiaApiKey) activeProvider = 'nvidia';
    } else if (activeProvider === 'openai' && !openaiApiKey) {
      if (evrenApiKey) activeProvider = 'evren';
      else if (xaiApiKey) activeProvider = 'grok';
      else if (geminiApiKey) activeProvider = 'gemini';
      else if (nvidiaApiKey) activeProvider = 'nvidia';
    } else if (activeProvider === 'nvidia' && !nvidiaApiKey) {
      if (evrenApiKey) activeProvider = 'evren';
      else if (xaiApiKey) activeProvider = 'grok';
      else if (openaiApiKey) activeProvider = 'openai';
      else if (geminiApiKey) activeProvider = 'gemini';
    } else if (activeProvider === 'gemini' && !geminiApiKey) {
      if (evrenApiKey) activeProvider = 'evren';
      else if (xaiApiKey) activeProvider = 'grok';
      else if (openaiApiKey) activeProvider = 'openai';
      else if (nvidiaApiKey) activeProvider = 'nvidia';
    }

    console.log(`[TelegramBot][AI] Aktif Sağlayıcı: ${activeProvider.toUpperCase()} | Model: ${activeProvider === 'evren' ? evrenModel : (activeProvider === 'grok' || activeProvider === 'xai' ? xaiModel : (activeProvider === 'openai' ? openaiModel : (activeProvider === 'nvidia' ? nvidiaModel : geminiModel)))}`);

    const prompt = `Sen Türkiye Cumhuriyeti Tekdüzen Hesap Planı'na ve KDV mevzuatına tam hâkim kıdemli bir Mali Müşavirsin (SMMM).
Görseldeki fiş veya faturayı bir mali müşavir titizliğiyle analiz et ve SADECE aşağıdaki JSON formatında çıktı ver.

KURALLAR:
1. GÜNCEL KDV MEVZUATI VE ÇOKLU KDV AYRIŞTIRMA (EN KRİTİK KURAL):
   - Geçerli resmi KDV oranları yalnızca %1, %10 ve %20'dir. %18 veya %8 görürsen güncel oranlara (%8 -> %10, %18 -> %20) dönüştür.
   - BAZI FİŞLERDE (ÖRN: KOÇTAŞ, BAUHAUS, METRO, MİGROS VB.) ALTTA KDV DÖKÜMÜ YAZMAZ, SADECE TEK BİR 'TOPKDV' VE 'TOPLAM' YAZAR; ANCAK HER ÜRÜNÜN YANINDA AÇIKÇA %10 VEYA %20 YAZAR!
   - Böyle fişlerde tüm fişi tek bir orana (%20) yığma! Ürün satırlarını tara:
     * %10 yazan ürünlerin tutarlarını topla -> %10 KDV Grubu Tutarı
     * %20 yazan ürünlerin tutarlarını topla -> %20 KDV Grubu Tutarı
     * Varsa %1 yazanları topla -> %1 KDV Grubu Tutarı
   - Her farklı KDV oranı için 1 adet JSON objesi oluştur. Tutarları toplamı fişin genel toplamına kuruşu kuruşuna eşit olmalıdır. Fişteki tüm kalemler aynı KDV oranındaysa sadece 1 adet JSON objesi üret.

2. KRİTİK UYARI - "TOPKDV" (TOPLAM KDV) TUZAĞI (EN YAYGIN HATA):
   - Fişlerin alt tarafında yazan 'TOPKDV' veya 'TOPLAM KDV' tutarı, fişteki TÜM KDV'LERİN (%10 + %20) toplamıdır!
   - KESİNLİKLE %20 grubunun tutarına veya KDV'sine bu TOPKDV tutarını yazma!
   - Fişte %10 KDV dökümü ve hemen altında TOPKDV varsa:
     * %20 grubunun dahil tutarı = Fiş Genel Toplamı - %10 Grubu Tutarı'dır!
     * Örneğin: Genel Toplam = 300 TL, %10 Grubu Dahil = 100 TL, TOPKDV = 42.42 TL ise:
       -> %20 Grubu Dahil Tutarı 200 TL'dir (300 - 100). Asla %20'ye 42.42 TL yazma!
     * Sağlama: (%10 Tutar) + (%20 Tutar) == Fiş Genel Toplamı olmalıdır.

3. Akaryakıt fişlerinde araç plakasını 'plate' alanına yaz.
4. Slipte kredi kartı ibaresi veya son 4 hane varsa 'odeme_sekli': 'KREDI_KARTI' yap, nakit ise 'NAKIT' yap.

Format:
{
  "faturalar": [
    {
      "tedarikciAdi": "firma adı",
      "tedarikciVkn": "VKN veya TCKN",
      "faturaNo": "fiş/belge no",
      "malHizmetAdi": "harcama açıklaması (market, akaryakıt vb.)",
      "faturaTarihi": "YYYY-MM-DD",
      "genel_toplam": "300.00",
      "toplam_kdv": "42.42",
      "tutar": "150.00",
      "kdv_orani": "20",
      "plate": "",
      "odeme_sekli": "NAKIT veya KREDI_KARTI"
    }
  ]
}
Eğer belge okunamıyorsa: {"hata": "Belge okunamadı"}`;

    let responseText = '';

    const callEvrenOcr = async () => {
      if (!evrenApiKey) return '';
      try {
        console.log(`[TelegramBot][EVREN] Analiz çağrılıyor... Model: ${evrenModel || 'dots-ocr'}`);
        return await evrenClient.analyzeDocument({
          imageBase64: base64Data,
          mimeType: mimeType || 'image/jpeg',
          apiKey: evrenApiKey,
          model: evrenModel || 'dots-ocr',
          prompt: prompt
        });
      } catch (err) {
        console.warn('[TelegramBot][EVREN] Analiz hatası:', err.message);
        return '';
      }
    };

    if (activeProvider === 'evren' && evrenApiKey) {
      responseText = await callEvrenOcr();
    }

    if (!responseText && (activeProvider === 'grok' || activeProvider === 'xai') && xaiApiKey) {
      const imageUrl = `data:${mimeType || 'image/jpeg'};base64,${base64Data}`;
      const candidateModels = Array.from(new Set([xaiModel, 'grok-2-vision-1212', 'grok-vision-beta', 'grok-2-1212', 'grok-beta'].filter(Boolean)));
      for (const m of candidateModels) {
        try {
          const xRes = await fetch('https://api.x.ai/v1/chat/completions', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${xaiApiKey}`
            },
            body: JSON.stringify({
              model: m,
              messages: [{
                role: 'user',
                content: [
                  { type: 'text', text: prompt },
                  { type: 'image_url', image_url: { url: imageUrl } }
                ]
              }],
              max_tokens: 4096,
              temperature: 0.1
            })
          });
          if (xRes.ok) {
            const xData = await xRes.json();
            const choice = xData.choices?.[0];
            responseText = choice?.message?.content || '';
            if (responseText) {
              console.log(`[TelegramBot][Grok] ${m} başarıyla yanıt verdi.`);
              break;
            }
          }
        } catch (e) {
          console.warn(`[TelegramBot][Grok] ${m} çağrı hatası:`, e.message);
        }
      }
    }

    if (!responseText && (activeProvider === 'openai' || (!responseText && activeProvider !== 'nvidia' && !responseText)) && openaiApiKey) {
      const imageUrl = `data:${mimeType || 'image/jpeg'};base64,${base64Data}`;
      const candidateModels = Array.from(new Set([openaiModel, 'gpt-4o-mini', 'gpt-4o'].filter(Boolean)));
      for (const m of candidateModels) {
        try {
          const oRes = await fetch('https://api.openai.com/v1/chat/completions', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${openaiApiKey}`
            },
            body: JSON.stringify({
              model: m,
              messages: [{
                role: 'user',
                content: [
                  { type: 'text', text: prompt },
                  { type: 'image_url', image_url: { url: imageUrl } }
                ]
              }],
              max_tokens: 4096,
              temperature: 0.1
            })
          });
          if (oRes.ok) {
            const oData = await oRes.json();
            const choice = oData.choices?.[0];
            responseText = choice?.message?.content || '';
            if (responseText) {
              console.log(`[TelegramBot][OpenAI] ${m} başarıyla yanıt verdi.`);
              break;
            }
          }
        } catch (e) {
          console.warn(`[TelegramBot][OpenAI] ${m} çağrı hatası:`, e.message);
        }
      }
    }

    if (!responseText && nvidiaApiKey) {
      const imageUrl = `data:${mimeType || 'image/jpeg'};base64,${base64Data}`;

      const callNvidia = async (targetModel) => {
        try {
          const nvRes = await fetch('https://integrate.api.nvidia.com/v1/chat/completions', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${nvidiaApiKey}`
            },
            body: JSON.stringify({
              model: targetModel,
              messages: [{
                role: 'user',
                content: [
                  { type: 'text', text: prompt },
                  { type: 'image_url', image_url: { url: imageUrl } }
                ]
              }],
              max_tokens: 4096,
              temperature: 0.1
            })
          });

          if (!nvRes.ok) {
            const errBody = await nvRes.text().catch(() => '');
            console.warn(`[TelegramBot][NVIDIA] ${targetModel} HTTP ${nvRes.status}:`, errBody);
            return '';
          }

          const nvData = await nvRes.json();
          const choice = nvData.choices?.[0];
          return choice?.message?.content || choice?.message?.reasoning_content || '';
        } catch (e) {
          console.warn(`[TelegramBot][NVIDIA] ${targetModel} çağrı hatası:`, e.message);
          return '';
        }
      };

      // Çalışan görsel/vision modelleri sırayla dene, geçersiz/kapanmış modelleri filtrele
      const candidateNvidiaModels = Array.from(new Set([
        nvidiaModel,
        'stepfun-ai/step-5-preview',
        'meta/llama-3.2-11b-vision-instruct',
        'meta/llama-3.2-90b-vision-instruct'
      ].filter(m => m && !m.includes('nemotron-parse') && !m.includes('phi-3-vision') && !m.includes('kimi-k3') && !m.includes('qwen2.5-vl-72b-instruct'))));

      for (const targetModel of candidateNvidiaModels) {
        responseText = await callNvidia(targetModel);
        if (responseText) {
          console.log(`[TelegramBot][NVIDIA] ${targetModel} başarıyla yanıt verdi.`);
          break;
        }
      }
    }

    // Eğer NVIDIA yanıt vermezse veya sağlayıcı Gemini ise Gemini ile çalış
    if (!responseText && geminiApiKey) {
      try {
        const safeGeminiModel = geminiModel && geminiModel.startsWith('gemini') ? geminiModel : 'gemini-2.5-flash';
        const gRes = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${safeGeminiModel}:generateContent?key=${geminiApiKey}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{
              parts: [
                { text: prompt },
                { inline_data: { mime_type: mimeType || 'image/jpeg', data: base64Data } }
              ]
            }],
            generationConfig: {
              responseMimeType: 'application/json',
              maxOutputTokens: 2048,
              temperature: 0.1
            }
          })
        });

        if (gRes.ok) {
          const gData = await gRes.json();
          responseText = gData.candidates?.[0]?.content?.parts?.[0]?.text || '';
        } else {
          const gErr = await gRes.text().catch(() => '');
          console.warn(`[TelegramBot][Gemini] HTTP ${gRes.status}:`, gErr);
        }
      } catch (gCatchErr) {
        console.warn('[TelegramBot][Gemini] İstek hatası:', gCatchErr.message);
      }
    }

    if (!responseText && evrenApiKey) {
      console.log('[TelegramBot] Diğer modeller yanıt vermedi, EVREN OCR deneniyor...');
      responseText = await callEvrenOcr();
    }

    if (!responseText) {
      throw new Error('Sistemde tanımlı aktif bir Yapay Zeka (EVREN OCR, OpenAI, Grok veya Gemini) API anahtarı bulunamadı veya model yanıt vermedi.');
    }

    // JSON Temizle ve Güvenli Parse Et
    if (!responseText || typeof responseText !== 'string') {
      throw new Error('Yapay zeka boş yanıt döndürdü.');
    }

    let clean = responseText
      .replace(/<think>[\s\S]*?<\/think>/gi, '')
      .replace(/```(?:json)?/gi, '')
      .replace(/```/g, '')
      .trim();

    // 1. Doğrudan parse etmeyi dene
    try {
      const parsed = JSON.parse(clean);
      if (parsed && typeof parsed === 'object') {
        if (Array.isArray(parsed)) return { faturalar: parsed };
        return parsed;
      }
    } catch (e) { }

    // 2. "faturalar" anahtarını içeren en uygun bloğu bul
    const faturalarIdx = clean.indexOf('"faturalar"');
    if (faturalarIdx !== -1) {
      const start = clean.lastIndexOf('{', faturalarIdx);
      const end = clean.lastIndexOf('}');
      if (start !== -1 && end > start) {
        try {
          const parsed = JSON.parse(clean.substring(start, end + 1));
          if (parsed && typeof parsed === 'object') return parsed;
        } catch (err) { }
      }
    }

    // 3. "hata" anahtarını içeren bloğu dene
    const hataIdx = clean.indexOf('"hata"');
    if (hataIdx !== -1) {
      const start = clean.lastIndexOf('{', hataIdx);
      const end = clean.lastIndexOf('}');
      if (start !== -1 && end > start) {
        try {
          return JSON.parse(clean.substring(start, end + 1));
        } catch (err) { }
      }
    }

    // 4. İlk { ile son } arasındaki en geniş bloğu dene
    const firstBrace = clean.indexOf('{');
    const lastBrace = clean.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      const candidate = clean.substring(firstBrace, lastBrace + 1);
      try {
        const parsed = JSON.parse(candidate);
        if (parsed && typeof parsed === 'object') return parsed;
      } catch (err) {
        try {
          const fixed = candidate.replace(/,\s*([}\]])/g, '$1');
          const parsed = JSON.parse(fixed);
          if (parsed && typeof parsed === 'object') return parsed;
        } catch (err2) { }
      }
    }

    // 5. İlk [ ile son ] arasındaki dizi bloğunu dene
    const firstSquare = clean.indexOf('[');
    const lastSquare = clean.lastIndexOf(']');
    if (firstSquare !== -1 && lastSquare > firstSquare) {
      const candidate = clean.substring(firstSquare, lastSquare + 1);
      try {
        const parsed = JSON.parse(candidate);
        if (Array.isArray(parsed)) return { faturalar: parsed };
      } catch (err) {
        try {
          const fixed = candidate.replace(/,\s*([}\]])/g, '$1');
          const parsed = JSON.parse(fixed);
          if (Array.isArray(parsed)) return { faturalar: parsed };
        } catch (err2) { }
      }
    }

    console.error('[TelegramBot][AI Parse Error] Ham yanıt:', responseText);
    throw new Error('Yapay zeka yanıtı geçerli JSON formatında değil.');
  }

  _consolidateInvoicesByKdv(items) {
    if (!Array.isArray(items) || items.length === 0) return [];

    const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
    const groups = {};

    for (let idx = 0; idx < items.length; idx++) {
      const item = items[idx];
      if (!item) continue;
      let rawKdv = String(item.kdv_orani ?? item.kdvOrani ?? item.kdv ?? '20').replace(/[^0-9]/g, '');
      if (rawKdv === '') rawKdv = '20';
      if (rawKdv === '8') rawKdv = '10';
      if (rawKdv === '18') rawKdv = '20';
      if (!['0', '1', '10', '20'].includes(rawKdv)) rawKdv = '20';

      const faturaNo = String(item.faturaNo || item.fatura_no || item.belgeNo || item.belge_no || '').trim().toLowerCase();
      const vendor = String(item.tedarikciVkn || item.tedarikci_vkn || item.tedarikciAdi || item.tedarikci_adi || '').trim().toLowerCase();
      const date = String(item.faturaTarihi || item.fatura_tarihi || item.tarih || '').trim();

      const receiptKey = faturaNo
        ? `no:${faturaNo}`
        : (vendor || date ? `v:${vendor}_d:${date}` : `idx:${idx}`);
      const groupKey = `${receiptKey}_kdv:${rawKdv}`;

      const numTutar = parseFloat(String(item.tutar || item.toplam_tutar || item.toplamTutar || item.amount || item.total || '0').replace(',', '.')) || 0;
      const itemName = String(item.malHizmetAdi || item.mal_hizmet_adi || item.urun_adi || item.urunAdi || item.aciklama || item.description || '').trim();

      if (!groups[groupKey]) {
        groups[groupKey] = {
          ...item,
          _receiptKey: receiptKey,
          kdv_orani: rawKdv,
          kdvOrani: rawKdv,
          _numericTotal: numTutar,
          _itemNames: itemName ? [itemName] : []
        };
      } else {
        groups[groupKey]._numericTotal += numTutar;
        if (itemName && !groups[groupKey]._itemNames.includes(itemName)) {
          groups[groupKey]._itemNames.push(itemName);
        }
        if (!groups[groupKey].plate && (item.plate || item.plaka || item.vehicle_plate)) {
          groups[groupKey].plate = item.plate || item.plaka || item.vehicle_plate;
        }
        if (!groups[groupKey].odeme_sekli && item.odeme_sekli) {
          groups[groupKey].odeme_sekli = item.odeme_sekli;
        }
        if (!groups[groupKey].kredi_karti_son4 && item.kredi_karti_son4) {
          groups[groupKey].kredi_karti_son4 = item.kredi_karti_son4;
        }
        if (!groups[groupKey].muhasebe_kodu && (item.muhasebe_kodu || item.muhasebeKodu)) {
          groups[groupKey].muhasebe_kodu = item.muhasebe_kodu || item.muhasebeKodu;
        }
      }
    }

    // ==================== ÇOKLU KDV VE TOPKDV OTOMATİK DÜZELTME + TEK KAYIT BİRLEŞTİRME ====================
    const receiptGroups = {};
    for (const g of Object.values(groups)) {
      const rKey = g._receiptKey || 'default';
      if (!receiptGroups[rKey]) receiptGroups[rKey] = [];
      receiptGroups[rKey].push(g);
    }

    const consolidatedReceipts = [];
    for (const rKey of Object.keys(receiptGroups)) {
      const subItems = receiptGroups[rKey];

      if (subItems.length > 1) {
        let genelToplam = 0;
        let topKdv = 0;
        for (const it of subItems) {
          const gt = parseFloat(String(it.genel_toplam || it.genelToplam || it.grandTotal || '0').replace(',', '.')) || 0;
          if (gt > genelToplam) genelToplam = gt;

          const tk = parseFloat(String(it.toplam_kdv || it.topkdv || it.toplamKdv || it.kdv_toplam || '0').replace(',', '.')) || 0;
          if (tk > topKdv) topKdv = tk;
        }

        const item20 = subItems.find(x => x.kdv_orani === '20');
        const otherItems = subItems.filter(x => x.kdv_orani !== '20');
        const sumOtherTutars = otherItems.reduce((acc, x) => acc + (x._numericTotal || 0), 0);

        if (item20 && otherItems.length > 0) {
          const currentTutar20 = item20._numericTotal || 0;
          const totalOfAllSubgroups = sumOtherTutars + currentTutar20;
          const isAssignedTopKdvDirectly = topKdv > 0 && Math.abs(currentTutar20 - topKdv) <= 0.5;
          const isSumMismatch = genelToplam > 0 && Math.abs(totalOfAllSubgroups - genelToplam) > 0.5 && totalOfAllSubgroups < genelToplam;

          if (genelToplam > 0 && (isAssignedTopKdvDirectly || isSumMismatch)) {
            const correctedTutar20 = Math.max(0, genelToplam - sumOtherTutars);
            if (correctedTutar20 > 0) {
              console.log(`[TelegramBot][Multi-KDV AutoFix] %20 grubuna TOPKDV atanması düzeltildi: ${currentTutar20} TL -> ${correctedTutar20.toFixed(2)} TL (Genel Toplam: ${genelToplam} TL)`);
              item20._numericTotal = round2(correctedTutar20);
            }
          } else if (topKdv > 0 && isAssignedTopKdvDirectly) {
            let otherKdvSum = 0;
            for (const oi of otherItems) {
              const rate = parseFloat(oi.kdv_orani) || 10;
              const mat = oi._numericTotal / (1 + rate / 100);
              otherKdvSum += (oi._numericTotal - mat);
            }
            const realKdv20 = Math.max(0, topKdv - otherKdvSum);
            const realTutar20 = round2(realKdv20 * 6);
            if (realTutar20 > 0) {
              console.log(`[TelegramBot][Multi-KDV AutoFix] TOPKDV üzerinden %20 tutarı türetildi: ${currentTutar20} TL -> ${realTutar20.toFixed(2)} TL`);
              item20._numericTotal = realTutar20;
            }
          }
        }
      }

      // 1 fiş / fatura = veritabanında TEK kayıt (kdv1, kdv10, kdv20 sütunlarında ayrı tutulur)
      const base = { ...subItems[0] };
      let totalGross = 0;
      let kdv1 = 0;
      let kdv10 = 0;
      let kdv20 = 0;
      let maxSubGross = -1;
      let dominantRate = base.kdv_orani || '20';
      const allNames = [];
      const activeRates = [];
      const kdvBreakdown = [];

      for (const sub of subItems) {
        const rateNum = parseFloat(sub.kdv_orani);
        const rate = Number.isFinite(rateNum) ? rateNum : 20;
        const tutarTur = String(sub.tutar_tur || sub.tutarTuru || 'dahil').toLowerCase();
        const rawVal = round2(sub._numericTotal || 0);
        const subMatrah = tutarTur === 'haric'
          ? rawVal
          : round2(rawVal / (1 + rate / 100));
        const subKdv = tutarTur === 'haric'
          ? round2(subMatrah * (rate / 100))
          : round2(rawVal - subMatrah);
        const subGross = tutarTur === 'haric' ? round2(subMatrah + subKdv) : rawVal;

        totalGross = round2(totalGross + subGross);
        if (rate === 1) kdv1 = round2(kdv1 + subKdv);
        else if (rate === 10) kdv10 = round2(kdv10 + subKdv);
        else if (rate === 20) kdv20 = round2(kdv20 + subKdv);

        if (subGross > maxSubGross) {
          maxSubGross = subGross;
          dominantRate = String(rate);
        }
        if (!activeRates.includes(`%${rate}`)) activeRates.push(`%${rate}`);
        kdvBreakdown.push({ oran: rate, matrah: subMatrah, kdv: subKdv, toplam: subGross });

        for (const nm of (sub._itemNames || [])) {
          if (nm && !allNames.includes(nm)) allNames.push(nm);
        }
        if (!base.plate && (sub.plate || sub.plaka || sub.vehicle_plate)) {
          base.plate = sub.plate || sub.plaka || sub.vehicle_plate;
        }
        if (!base.odeme_sekli && sub.odeme_sekli) base.odeme_sekli = sub.odeme_sekli;
        if (!base.kredi_karti_son4 && sub.kredi_karti_son4) base.kredi_karti_son4 = sub.kredi_karti_son4;
        if (!base.muhasebe_kodu && (sub.muhasebe_kodu || sub.muhasebeKodu)) {
          base.muhasebe_kodu = sub.muhasebe_kodu || sub.muhasebeKodu;
        }
      }

      const oivVal = round2(parseFloat(String(base.oiv_tutari || base.oivTutari || '0').replace(',', '.')) || 0);
      const totalKdv = round2(kdv1 + kdv10 + kdv20);
      const totalMatrah = Math.max(0, round2(totalGross - oivVal - totalKdv));

      base.tutar = totalGross.toFixed(2);
      base.toplamTutar = base.tutar;
      base.toplam_tutar = base.tutar;
      base.tutar_tur = 'dahil';
      base.kdv_orani = dominantRate;
      base.kdvOrani = dominantRate;
      base.matrah = totalMatrah;
      base.kdvTutari = totalKdv;
      base.kdv_tutari = totalKdv;
      base.kdv1 = kdv1;
      base.kdv10 = kdv10;
      base.kdv20 = kdv20;
      base.oiv_tutari = oivVal;
      base._kdvLabel = activeRates.join(' + ');
      base.vergi_detay_json = subItems.length > 1 ? JSON.stringify({ multiKdv: kdvBreakdown }) : null;

      if (allNames.length === 1) {
        base.malHizmetAdi = subItems.length > 1 ? `${allNames[0]} (${activeRates.join('+')})` : allNames[0];
      } else if (allNames.length > 1) {
        const joined = allNames.slice(0, 3).join(', ');
        base.malHizmetAdi = `${joined}${allNames.length > 3 ? ' vb.' : ''}${subItems.length > 1 ? ` (${activeRates.join('+')} KDV)` : ''}`;
      }

      delete base._receiptKey;
      delete base._numericTotal;
      delete base._itemNames;
      consolidatedReceipts.push(base);
    }

    return consolidatedReceipts;
  }

  async _saveInvoiceToDatabase(item, base64Data, senderInfo) {
    const compId = this.companyId || 1;
    const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
    const { autoInvoiceFetcher } = await import('./autoInvoiceFetcher.js');

    const rawFaturaNo = String(item.faturaNo || item.fatura_no || '').trim();
    const cleanVkn = String(item.tedarikciVkn || item.tedarikci_vkn || '').replace(/\s+/g, '').trim();
    const tedarikciAdi = String(item.tedarikciAdi || item.tedarikci_adi || 'Telegram Fiş Harcaması').trim();

    if (rawFaturaNo.length >= 3) {
      const exists = await autoInvoiceFetcher._isInvoiceExists(compId, null, rawFaturaNo, 'alis', cleanVkn);
      if (exists) {
        this.addLog('info', `Mükerrer fiş engellendi: ${tedarikciAdi} - ${rawFaturaNo}`);
        return { duplicate: true, faturaNo: rawFaturaNo, tedarikciAdi };
      }
    }

    const tutar = round2(parseFloat(String(item.tutar || item.toplamTutar || '0').replace(',', '.')) || 0);
    const kdvOraniRaw = item.kdv_orani !== undefined && item.kdv_orani !== null && String(item.kdv_orani) !== ''
      ? parseFloat(String(item.kdv_orani))
      : 20;
    const kdvOrani = Number.isFinite(kdvOraniRaw) ? kdvOraniRaw : 20;
    const oivTutari = round2(parseFloat(String(item.oiv_tutari || item.oivTutari || '0').replace(',', '.')) || 0);

    let kdv1 = round2(item.kdv1 || 0);
    let kdv10 = round2(item.kdv10 || 0);
    let kdv20 = round2(item.kdv20 || 0);
    const hasBucketKdv = (kdv1 + kdv10 + kdv20) > 0;

    const kdvTutari = item.kdvTutari !== undefined
      ? round2(item.kdvTutari)
      : (hasBucketKdv ? round2(kdv1 + kdv10 + kdv20) : round2((tutar - oivTutari) - ((tutar - oivTutari) / (1 + kdvOrani / 100))));
    const matrah = item.matrah !== undefined
      ? round2(item.matrah)
      : Math.max(0, round2(tutar - oivTutari - kdvTutari));

    if (!hasBucketKdv && kdvTutari > 0) {
      if (kdvOrani === 1) kdv1 = kdvTutari;
      else if (kdvOrani === 10 || kdvOrani === 8) kdv10 = kdvTutari;
      else if (kdvOrani > 0) kdv20 = kdvTutari;
    }

    const faturaId = 'a_tg_' + Date.now().toString() + Math.random().toString(36).substr(2, 4);
    const faturaTarihi = item.faturaTarihi || item.fatura_tarihi || new Date().toISOString().split('T')[0];
    const faturaNo = rawFaturaNo || 'TG-' + Date.now().toString().slice(-6);
    const malHizmetAdi = String(item.malHizmetAdi || 'Fiş / Harcama').trim();
    const odemeSekli = String(item.odeme_sekli || 'NAKIT').toUpperCase();
    const odemeDurumu = odemeSekli === 'ACIK_HESAP' || odemeSekli === 'VADELI' ? 'odenmedi' : 'odendi';

    // 1. Cari eşleştirme (VKN varsa eşle, yoksa ünvandan ara)
    let cariId = null;
    let cariMuhasebeKodu = '';
    if (cleanVkn.length >= 10) {
      const cRs = await client.execute({
        sql: 'SELECT id, muhasebe_kodu FROM cariler WHERE company_id = ? AND TRIM(vkn_tckn) = ? LIMIT 1',
        args: [compId, cleanVkn]
      }).catch(() => ({ rows: [] }));
      if (cRs.rows.length > 0) {
        cariId = cRs.rows[0].id;
        cariMuhasebeKodu = cRs.rows[0].muhasebe_kodu || '';
      }
    } else if (tedarikciAdi && tedarikciAdi !== 'Telegram Fiş Harcaması') {
      const cRs = await client.execute({
        sql: 'SELECT id, muhasebe_kodu FROM cariler WHERE company_id = ? AND LOWER(TRIM(unvan)) = LOWER(?) LIMIT 1',
        args: [compId, tedarikciAdi]
      }).catch(() => ({ rows: [] }));
      if (cRs.rows.length > 0) {
        cariId = cRs.rows[0].id;
        cariMuhasebeKodu = cRs.rows[0].muhasebe_kodu || '';
      }
    }

    // 2. Şirketin hesap planından yaprak (alt) hesap çözümleyici (kök '770'/'100' basılmasını önler)
    const planRs = await client.execute({
      sql: "SELECT kod FROM luca_hesap_plani WHERE company_id = ? AND (kod LIKE '770%' OR kod LIKE '760%' OR kod LIKE '740%' OR kod LIKE '100%' OR kod LIKE '108%' OR kod LIKE '300%' OR kod LIKE '309%' OR kod LIKE '320%') ORDER BY kod ASC",
      args: [compId]
    }).catch(() => ({ rows: [] }));
    const allCodes = (planRs.rows || []).map(r => String(r.kod || '').trim()).filter(Boolean);
    const findLeafByPrefix = (prefixes, fallback) => {
      const leaf = allCodes.find(k =>
        prefixes.some(p => k.startsWith(p)) &&
        !allCodes.some(o => o !== k && (o.startsWith(k + '.') || o.startsWith(k + ' ') || o.startsWith(k + '-')))
      );
      return leaf || fallback;
    };

    // 3. Ana gider muhasebe kodunu belirle: AI Kuralları -> Geçmiş Tedarikçi Faturası -> Semantik Hesap Planı -> Yaprak 770
    let muhasebeKodu = '';
    const searchText = `${tedarikciAdi} ${malHizmetAdi}`.toLocaleLowerCase('tr-TR');
    const ruleRs = await client.execute({
      sql: "SELECT anahtar_kelime, muhasebe_kodu FROM yapay_zeka_kurallari WHERE company_id = ? AND (kural_tipi = 'fatura' OR kural_tipi IS NULL)",
      args: [compId]
    }).catch(() => ({ rows: [] }));
    for (const r of ruleRs.rows || []) {
      const kw = String(r.anahtar_kelime || '').trim().toLocaleLowerCase('tr-TR');
      if (kw && searchText.includes(kw) && r.muhasebe_kodu) {
        muhasebeKodu = String(r.muhasebe_kodu).trim();
        break;
      }
    }
    if (!muhasebeKodu && cleanVkn.length >= 10) {
      const pastRs = await client.execute({
        sql: "SELECT muhasebe_kodu FROM alis_faturalari WHERE company_id = ? AND TRIM(tedarikci_vkn) = ? AND muhasebe_kodu IS NOT NULL AND muhasebe_kodu != '' AND muhasebe_kodu != '770' ORDER BY fatura_tarihi DESC LIMIT 1",
        args: [compId, cleanVkn]
      }).catch(() => ({ rows: [] }));
      if (pastRs.rows.length > 0) muhasebeKodu = String(pastRs.rows[0].muhasebe_kodu).trim();
    }
    if (!muhasebeKodu) {
      muhasebeKodu = await autoInvoiceFetcher._matchExpenseCodeFromCompanyPlan(compId, `${tedarikciAdi} ${malHizmetAdi}`) || '';
    }
    if (!muhasebeKodu) {
      muhasebeKodu = findLeafByPrefix(['770'], '770.01.001');
    }

    // 4. Karşı hesap kodunu belirle (Kredi Kartı / Açık Hesap / Kasa)
    let kdvSettings = {};
    const ksRs = await client.execute({
      sql: "SELECT setting_value FROM company_settings WHERE company_id = ? AND setting_key = 'luca_kdv_ayarlari' LIMIT 1",
      args: [compId]
    }).catch(() => ({ rows: [] }));
    if (ksRs.rows.length > 0 && ksRs.rows[0].setting_value) {
      try { kdvSettings = JSON.parse(ksRs.rows[0].setting_value); } catch { }
    }

    let karsiHesapKodu = '';
    if (odemeSekli === 'KREDI_KARTI') {
      const last4 = String(item.kredi_karti_son4 || '').trim();
      if (last4) {
        const bRs = await client.execute({
          sql: 'SELECT muhasebe_kodu, kart_no FROM banka_hesaplari WHERE company_id = ?',
          args: [compId]
        }).catch(() => ({ rows: [] }));
        const matchedBank = (bRs.rows || []).find(b => b.kart_no && String(b.kart_no).endsWith(last4) && b.muhasebe_kodu);
        if (matchedBank) karsiHesapKodu = String(matchedBank.muhasebe_kodu).trim();
      }
      if (!karsiHesapKodu) {
        karsiHesapKodu = kdvSettings.varsayilanKrediKartiKodu || findLeafByPrefix(['309', '300', '108'], '309.01');
      }
    } else if (odemeDurumu === 'odenmedi' && cariId) {
      karsiHesapKodu = cariMuhasebeKodu || findLeafByPrefix(['320'], '320.01');
    } else {
      karsiHesapKodu = kdvSettings.varsayilanKasaKodu || findLeafByPrefix(['100'], '100.01');
    }

    const todayStr = new Date().toISOString().split('T')[0];

    // Alış faturası olarak ekle
    await client.execute({
      sql: `INSERT INTO alis_faturalari (
        id, fatura_no, fatura_tarihi, tedarikci_adi, tedarikci_vkn, mal_hizmet_adi,
        toplam_tutar, kdv_orani, kdv_tutari, matrah, tevkifat_orani, tevkifat_tutari,
        stopaj_orani, stopaj_tutari, muhasebe_kodu, karsi_hesap_kodu, pdf_dosya, pdf_dosya_adi,
        odeme_tarihi, odeme_durumu, odeme_dekontu, odeme_dekontu_adi, cari_id, vade_tarihi,
        aciklama, olusturma_tarihi, company_id, urun_id, depo_id, vehicle_plate,
        kdv1, kdv10, kdv20, oiv_tutari, vergi_detay_json
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      args: [
        faturaId,
        faturaNo,
        faturaTarihi,
        tedarikciAdi,
        cleanVkn,
        malHizmetAdi,
        tutar,
        kdvOrani,
        kdvTutari,
        matrah,
        '0', 0,
        '0', 0,
        muhasebeKodu,
        karsiHesapKodu,
        saveBase64File(`data:image/jpeg;base64,${base64Data}`, `telegram_fis_${faturaNo}.jpg`, 'fisler'),
        `telegram_fis_${faturaNo}.jpg`,
        odemeDurumu === 'odendi' ? faturaTarihi : null,
        odemeDurumu,
        null,
        'telegram_bot',
        cariId,
        null,
        `Telegram (${senderInfo}) üzerinden otomatik aktarıldı.${item.plate ? ` Plaka: ${item.plate}` : ''}`,
        todayStr,
        compId,
        null, null,
        item.plate || null,
        kdv1, kdv10, kdv20, oivTutari,
        item.vergi_detay_json || null
      ]
    });

    // Cari eşleştiyse cari ekstre hareketini de senkronize et
    if (cariId) {
      const chStmts = [
        {
          sql: `INSERT INTO cari_hareketler (
            id, cari_id, tarih, islem_turu, tutar, aciklama, bagli_fatura_id, olusturma_tarihi, company_id
          ) VALUES (?, ?, ?, 'alis_faturasi', ?, ?, ?, ?, ?)`,
          args: [
            'ch_tg_' + Date.now().toString() + Math.random().toString(36).substr(2, 4),
            cariId,
            faturaTarihi,
            tutar,
            `Alış Fişi/Faturası (${tedarikciAdi} - ${faturaNo})`,
            faturaId,
            todayStr,
            compId
          ]
        }
      ];
      if (odemeDurumu === 'odendi') {
        chStmts.push({
          sql: `INSERT INTO cari_hareketler (
            id, cari_id, tarih, islem_turu, tutar, aciklama, bagli_fatura_id, olusturma_tarihi, company_id
          ) VALUES (?, ?, ?, 'odeme', ?, ?, ?, ?, ?)`,
          args: [
            'ch_tgp_' + Date.now().toString() + Math.random().toString(36).substr(2, 4),
            cariId,
            faturaTarihi,
            tutar,
            `Fiş Ödemesi - ${odemeSekli} (${faturaNo})`,
            faturaId,
            todayStr,
            compId
          ]
        });
      }
      await client.batch(chStmts, 'write').catch((e) => console.warn('[TelegramBot] Cari hareket eklenemedi:', e.message));
    }

    if (String(muhasebeKodu || '').trim().startsWith('15') && malHizmetAdi) {
      try {
        const { stockSyncService } = await import('./stockSyncService.js');
        await stockSyncService.syncInvoiceStockMovements(compId, {
          faturaId,
          faturaTipi: 'alis',
          items: [{ name: malHizmetAdi, miktar: 1, birimFiyat: Number(matrah) || Number(tutar) || 0 }],
          faturaNo,
          faturaTarihi,
          muhasebeKodu,
        });
      } catch (stErr) {
        console.warn('[TelegramBot] Stok parti senkronizasyon uyarısı:', stErr.message);
      }
    }

    return {
      faturaId,
      faturaNo,
      faturaTarihi,
      tedarikciAdi,
      toplamTutar: tutar,
      kdvOrani,
      kdvLabel: item._kdvLabel || `%${kdvOrani}`,
      kdvTutari,
      malHizmetAdi,
      plate: item.plate,
      odemeSekli: item.odeme_sekli
    };
  }
}

export const telegramBotService = new TelegramBotService();
