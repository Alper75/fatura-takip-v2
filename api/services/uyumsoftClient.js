import soap from 'soap';

export class UyumsoftClient {
  constructor(username, password, isTest = true) {
    this.username = username;
    this.password = password;
    this.isTest = isTest;
    this.apiUrl = isTest
      ? 'https://efatura-test.uyumsoft.com.tr/Services/Integration?wsdl'
      : 'https://efatura.uyumsoft.com.tr/Services/Integration?wsdl';
    this.voucherApiUrl = isTest
      ? 'https://efatura-test.uyumsoft.com.tr/Services/VoucherIntegration?wsdl'
      : 'https://efatura.uyumsoft.com.tr/Services/VoucherIntegration?wsdl';
    this.client = null;
    this.voucherClient = null;
  }

  async init() {
    const initClient = async (url) => {
      const client = await soap.createClientAsync(url, {
        ignoredNamespaces: {
          namespaces: ['targetNamespace', 'typedNamespace'],
          override: true
        }
      });
      
      if (client.wsdl) {
        const defaultXmlns = client.wsdl.xmlnsInEnvelope || '';
        let addXmlns = '';
        if (!defaultXmlns.includes('xmlns:ns1=')) addXmlns += ' xmlns:ns1="http://www.w3.org/2001/XMLSchema"';
        if (!defaultXmlns.includes('xmlns:ns2=')) addXmlns += ' xmlns:ns2="http://schemas.microsoft.com/2003/10/Serialization/"';
        client.wsdl.xmlnsInEnvelope = defaultXmlns + addXmlns;
      }

      const wsSecurity = new soap.WSSecurity(this.username, this.password, {
        hasTimeStamp: false,
        hasTokenCreated: false
      });
      client.setSecurity(wsSecurity);
      return client;
    };

    if (!this.client) {
      this.client = await initClient(this.apiUrl);
    }
    if (!this.voucherClient) {
      this.voucherClient = await initClient(this.voucherApiUrl);
    }
  }

  _extractFaultMessage(error) {
    let msg = error.message;
    try {
      if (error.root && error.root.Envelope && error.root.Envelope.Body && error.root.Envelope.Body.Fault) {
        const fault = error.root.Envelope.Body.Fault;
        msg = fault.faultstring?.$value || fault.faultstring || msg;
      } else if (error.response && error.response.data) {
        msg += ' (HTTP ' + error.response.status + ')';
      }
    } catch (e) {}
    return msg;
  }

  /**
   * Get Invoices (Inbox/Outbox) with automatic multi-page collection
   */
  async getDocumentList(documentType = 'EINVOICE', beginDate, endDate, opType = 2 /* 2: INCOMING, 1: OUTGOING */, dateBy = 1 /* 1: Fatura Tarihi, 0: Oluşturma Tarihi */) {
    await this.init();

    try {
      const bDate = beginDate.split('T')[0] + 'T00:00:00';
      const eDate = endDate.split('T')[0] + 'T23:59:59';
      
      const allItems = [];

      // Loop through all pages until an empty page is returned
      for (let pageIndex = 0; pageIndex < 30; pageIndex++) {
        const queryObj = {
          attributes: { PageIndex: pageIndex, PageSize: 100 }
        };

        if (dateBy === 1) {
          queryObj.ExecutionStartDate = bDate;
          queryObj.ExecutionEndDate = eDate;
          queryObj.SortColumn = 'ExecutionDate';
        } else {
          queryObj.CreateStartDate = bDate;
          queryObj.CreateEndDate = eDate;
          queryObj.SortColumn = 'CreateDate';
        }

        const args = { query: queryObj };
        let result;
        if (opType === 2) {
          [result] = await this.client.GetInboxInvoiceListAsync(args);
        } else {
          [result] = await this.client.GetOutboxInvoiceListAsync(args);
        }

        const resVal = result?.GetInboxInvoiceListResult?.Value || result?.GetOutboxInvoiceListResult?.Value;
        let itemsRaw = resVal?.Items;
        if (itemsRaw && typeof itemsRaw === 'object' && !Array.isArray(itemsRaw)) {
          const keys = Object.keys(itemsRaw);
          if (keys.length === 1 && Array.isArray(itemsRaw[keys[0]])) {
            itemsRaw = itemsRaw[keys[0]];
          } else if (keys.length === 1) {
            itemsRaw = [itemsRaw[keys[0]]];
          }
        }

        const itemsArr = Array.isArray(itemsRaw) ? itemsRaw : (itemsRaw ? [itemsRaw] : []);
        if (itemsArr.length === 0) break;
        
        allItems.push(...itemsArr);
      }

      const mappedDocs = allItems.map(item => ({
        documentUuid: item.InvoiceId || item.Id || item.uuid || item.invoiceId || item.id,
        uuid: item.InvoiceId || item.Id || item.uuid || item.invoiceId || item.id,
        documentId: item.DocumentId || item.FaturaNo || item.documentId,
        invoiceNumber: item.DocumentId || item.FaturaNo || item.documentId,
        faturaNo: item.DocumentId || item.FaturaNo || item.documentId
      })).filter(doc => doc.documentUuid);

      return { success: true, data: { docList: { Document: mappedDocs } } };
    } catch (error) {
      console.error('Uyumsoft GetDocumentList Error:', error);
      return { success: false, message: this._extractFaultMessage(error) };
    }
  }

  /**
   * Get E-SMM (Vouchers) with automatic multi-page collection & dual-date merge
   */
  async getVoucherList(beginDate, endDate, opType = 1 /* 1: OUTBOX, 2: INBOX */, dateBy = 1 /* 1: Belge/Makbuz Tarihi, 0: Oluşturma Tarihi */) {
    await this.init();
    try {
      const bDate = beginDate.split('T')[0] + 'T00:00:00';
      const eDate = endDate.split('T')[0] + 'T23:59:59';

      const allItems = [];

      // 1. Query by Document Date across all pages
      for (let pageIndex = 0; pageIndex < 30; pageIndex++) {
        let args;
        if (opType === 2) {
          args = {
            context: {
              attributes: { PageIndex: pageIndex, PageSize: 100 },
              DocumentDate: { Begin: bDate, End: eDate }
            }
          };
        } else {
          args = {
            context: {
              attributes: { PageIndex: pageIndex, PageSize: 100 },
              DocumentStartDate: bDate,
              DocumentEndDate: eDate,
              SortColumn: 'DocumentDate'
            }
          };
        }

        let result;
        if (opType === 2) {
          [result] = await this.voucherClient.QueryInboxVoucherListAsync(args);
        } else {
          [result] = await this.voucherClient.QueryVoucherListAsync(args);
        }

        const resVal = result?.QueryInboxVoucherListResult?.Value || result?.QueryVoucherListResult?.Value;
        let itemsRaw = resVal?.Items;
        if (itemsRaw && typeof itemsRaw === 'object' && !Array.isArray(itemsRaw)) {
          const keys = Object.keys(itemsRaw);
          if (keys.length === 1 && Array.isArray(itemsRaw[keys[0]])) itemsRaw = itemsRaw[keys[0]];
          else if (keys.length === 1) itemsRaw = [itemsRaw[keys[0]]];
        }

        const itemsArr = Array.isArray(itemsRaw) ? itemsRaw : (itemsRaw ? [itemsRaw] : []);
        if (itemsArr.length === 0) break;
        allItems.push(...itemsArr);
      }

      // 2. Also Query by Creation Date across all pages (catches makbuzlar created in this range with different document dates)
      for (let pageIndex = 0; pageIndex < 30; pageIndex++) {
        let args;
        if (opType === 2) {
          args = {
            context: {
              attributes: { PageIndex: pageIndex, PageSize: 100 },
              CreationDate: { Begin: bDate, End: eDate }
            }
          };
        } else {
          args = {
            context: {
              attributes: { PageIndex: pageIndex, PageSize: 100 },
              CreationStartDate: bDate,
              CreationEndDate: eDate,
              SortColumn: 'CreateDate'
            }
          };
        }

        let result;
        if (opType === 2) {
          [result] = await this.voucherClient.QueryInboxVoucherListAsync(args);
        } else {
          [result] = await this.voucherClient.QueryVoucherListAsync(args);
        }

        const resVal = result?.QueryInboxVoucherListResult?.Value || result?.QueryVoucherListResult?.Value;
        let itemsRaw = resVal?.Items;
        if (itemsRaw && typeof itemsRaw === 'object' && !Array.isArray(itemsRaw)) {
          const keys = Object.keys(itemsRaw);
          if (keys.length === 1 && Array.isArray(itemsRaw[keys[0]])) itemsRaw = itemsRaw[keys[0]];
          else if (keys.length === 1) itemsRaw = [itemsRaw[keys[0]]];
        }

        const itemsArr = Array.isArray(itemsRaw) ? itemsRaw : (itemsRaw ? [itemsRaw] : []);
        if (itemsArr.length === 0) break;
        allItems.push(...itemsArr);
      }

      // Map distinct vouchers
      const seenIds = new Set();
      const mappedDocs = [];

      for (const item of allItems) {
        const uuid = item.Identifier || item.Id || item.uuid || item.InvoiceId;
        if (!uuid || seenIds.has(uuid)) continue;
        seenIds.add(uuid);

        let docDate = '-';
        if (item.DocumentDate) {
          try { docDate = new Date(item.DocumentDate).toISOString().split('T')[0]; } catch(e){}
        } else if (item.CreateDateUtc || item.CreationDate) {
          try { docDate = new Date(item.CreateDateUtc || item.CreationDate).toISOString().split('T')[0]; } catch(e){}
        }

        const payableAmount = parseFloat(item.PayableAmount) || 0;
        const grossTotal = parseFloat(item.GrossTotal || item.VatTaxableAmount) || 0;
        const totalTax = parseFloat(item.TotalTaxAmount || item.VatAmount) || 0;
        const stoppageAmount = parseFloat(item.StoppageAmount || item.WithholdingTaxAmount || item.WithholdingAmount || item.TotalWithholdingTaxAmount) || 0;
        const stoppageRate = parseFloat(item.WithholdingTaxRate || item.WithholdingRate || item.StoppageRate) || 0;
        const witholdingAmount = parseFloat(item.WitholdingAmount || item.WithholdingAmount) || 0;

        mappedDocs.push({
          documentUuid: uuid,
          uuid: uuid,
          documentId: item.VoucherNumber || item.FaturaNo || item.LocalDocumentId || uuid,
          invoiceNumber: item.VoucherNumber || item.FaturaNo || item.LocalDocumentId || uuid,
          faturaNo: item.VoucherNumber || item.FaturaNo || item.LocalDocumentId || uuid,
          isPrePopulated: true,
          senderName: item.TargetTitle || 'Bilinmiyor',
          senderVkn: item.TargetVknTckn || '-',
          issueDate: docDate,
          payableAmount: payableAmount,
          matrah: grossTotal > 0 ? grossTotal : (payableAmount - totalTax + stoppageAmount),
          taxTotal: totalTax,
          kdvTutari: totalTax,
          kdvOrani: grossTotal > 0 && totalTax > 0 ? Math.round((totalTax / grossTotal) * 100) : 20,
          currencyCode: item.CurrencyCode || 'TRY',
          stopajTutari: stoppageAmount,
          stopajOrani: stoppageRate,
          tevkifatTutari: witholdingAmount,
          tevkifatOrani: 0,
          faturaAciklama: 'e-SMM Makbuzu'
        });
      }

      return { success: true, data: { docList: { Document: mappedDocs } } };
    } catch (error) {
      console.error('Uyumsoft GetVoucherList Error:', error);
      return { success: false, message: this._extractFaultMessage(error) };
    }
  }

  /**
   * Uyumsoft BasicIntegration üzerinden gelen/giden e-Fatura veya e-Arşiv UBL XML / ZIP verisini çeker.
   * opType = 2 (Gelen / Inbox), opType = 1 (Giden / Outbox)
   */
  async getDocumentData(uuid, opType = 2) {
    await this.init();
    const args = { invoiceId: uuid };
    const methodOrder =
      opType === 1
        ? ['GetOutboxInvoiceDataAsync', 'GetOutboxInvoiceAsync', 'GetEArchiveInvoiceDataAsync', 'GetInboxInvoiceDataAsync', 'GetInboxInvoiceAsync']
        : ['GetInboxInvoiceDataAsync', 'GetInboxInvoiceAsync', 'GetOutboxInvoiceDataAsync', 'GetOutboxInvoiceAsync', 'GetEArchiveInvoiceDataAsync'];

    let lastError = 'Fatura XML verisi alınamadı';
    for (const methodName of methodOrder) {
      if (typeof this.client?.[methodName] !== 'function') continue;
      try {
        const [result] = await this.client[methodName](args);
        const resKey = methodName.replace(/Async$/, 'Result');
        const resNode = result?.[resKey];
        if (resNode?.IsSucceded === false) {
          if (resNode.Message) lastError = resNode.Message;
          continue;
        }
        const val = resNode?.Value;
        const rawData =
          val?.Data ??
          val?.BinaryData ??
          val?.Xml ??
          val?.InnerXml ??
          (typeof val === 'string' ? val : null);

        if (rawData) {
          const base64Val =
            typeof rawData === 'string' && rawData.trim().startsWith('<')
              ? Buffer.from(rawData, 'utf8').toString('base64')
              : String(rawData);
          return {
            success: true,
            data: {
              document: {
                binaryData: {
                  Value: base64Val
                }
              }
            }
          };
        }
      } catch (err) {
        lastError = this._extractFaultMessage(err);
      }
    }

    return { success: false, message: lastError };
  }

  async getVoucherData(uuid) {
    await this.init();
    try {
      const args = { documentId: uuid };
      const [result] = await this.voucherClient.GetVoucherSourceAsync(args);
      
      let xmlData = '';
      if (result?.GetVoucherSourceResult?.Value?.AdditionalData?.Value) {
        xmlData = result.GetVoucherSourceResult.Value.AdditionalData.Value;
      } else {
        xmlData = '<DummyVoucherXml></DummyVoucherXml>';
      }
      
      return {
        success: true,
        data: {
          document: {
            binaryData: {
              Value: Buffer.from(xmlData).toString('base64')
            }
          }
        }
      };
    } catch (error) {
      console.error('Uyumsoft GetVoucherData Error:', error);
      return { success: false, message: this._extractFaultMessage(error) };
    }
  }

  async getDocumentPdf(uuid) {
    await this.init();
    try {
      const args = { invoiceId: uuid };
      const [result] = await this.client.GetInvoicePdfAsync(args);
      
      if (result?.GetInvoicePdfResult?.Value) {
        return {
          success: true,
          data: {
            document: {
              binaryData: {
                Value: result.GetInvoicePdfResult.Value
              }
            }
          }
        };
      }
      return { success: false, message: 'PDF alınamadı' };
    } catch (error) {
      return { success: false, message: this._extractFaultMessage(error) };
    }
  }

  async getVoucherPdf(uuid) {
    await this.init();
    try {
      const args = { documentId: uuid };
      const [result] = await this.voucherClient.GetVoucherPdfAsync(args);
      
      if (result?.GetVoucherPdfResult?.Value) {
        return {
          success: true,
          data: {
            document: {
              binaryData: {
                Value: result.GetVoucherPdfResult.Value
              }
            }
          }
        };
      }
      return { success: false, message: 'Makbuz PDF alınamadı' };
    } catch (error) {
      return { success: false, message: this._extractFaultMessage(error) };
    }
  }

  /**
   * Alıcının GİB e-Fatura mükellefi olup olmadığını sorgular.
   */
  async checkGibUser(vknOrTckn) {
    await this.init();
    const clean = String(vknOrTckn || '').trim();
    if (!clean || clean === '11111111111') {
      return { isEInvoice: false, alias: null };
    }
    try {
      if (typeof this.client.IsEInvoiceUserAsync !== 'function') {
        return { isEInvoice: false, alias: null };
      }
      const [result] = await this.client.IsEInvoiceUserAsync({ vknTckn: clean, alias: '' });
      const resVal = result?.IsEInvoiceUserResult;
      const isUser = Boolean(resVal?.Value === true || resVal?.Value === 'true');
      let alias = null;
      if (isUser && typeof this.client.GetUserAliassesAsync === 'function') {
        try {
          const [aliasRes] = await this.client.GetUserAliassesAsync({ vknTckn: clean });
          const raw = aliasRes?.GetUserAliassesResult?.Value?.ReceiverboxAliases?.AliasInfo;
          const list = Array.isArray(raw) ? raw : (raw ? [raw] : []);
          alias = list[0]?.Alias || list[0]?.Name || null;
        } catch {
          alias = null;
        }
      }
      return { isEInvoice: isUser, alias };
    } catch (error) {
      console.warn('[Uyumsoft] checkGibUser uyarısı:', this._extractFaultMessage(error));
      return { isEInvoice: false, alias: null };
    }
  }

  /**
   * UBL-TR 1.2 XML faturasını Uyumsoft üzerinden gönderir (veya taslak kaydeder).
   */
  async sendDocument(xmlString, options = {}) {
    await this.init();
    const {
      isEArchive = false,
      targetAlias = null,
      targetVkn = '',
      targetTitle = '',
      saveAsDraft = false
    } = options;

    try {
      const invoiceInfo = {
        LocalDocumentId: options.localDocumentId || undefined,
        Scenario: isEArchive ? 'EArchive' : 'eInvoice',
        Data: Buffer.from(xmlString, 'utf8').toString('base64'),
        TargetCustomer: {
          VknTckn: String(targetVkn || '').trim(),
          Title: String(targetTitle || '').trim(),
          Alias: isEArchive ? '' : (targetAlias || '')
        }
      };

      const methodName = saveAsDraft ? 'SaveAsDraftAsync' : 'SendInvoiceAsync';
      if (typeof this.client[methodName] !== 'function') {
        return {
          success: false,
          message: `Uyumsoft SOAP istemcisinde ${methodName} metodu bulunamadı.`
        };
      }

      const [result] = await this.client[methodName]({
        invoices: {
          InvoiceInfo: [invoiceInfo]
        }
      });

      const key = saveAsDraft ? 'SaveAsDraftResult' : 'SendInvoiceResult';
      const res = result?.[key];
      const isSucc = Boolean(res?.IsSucceded === true || res?.IsSucceded === 'true');
      const valArr = res?.Value?.InvoiceIdentities?.InvoiceIdentity || res?.Value;
      const first = Array.isArray(valArr) ? valArr[0] : valArr;

      if (isSucc) {
        return {
          success: true,
          refId: first?.Id || first?.UUID || null,
          invoiceNo: first?.Number || null,
          message: res?.Message || 'Fatura Uyumsoft üzerinden gönderildi.'
        };
      }
      return {
        success: false,
        message: res?.Message || 'Uyumsoft fatura gönderimi başarısız oldu.'
      };
    } catch (error) {
      console.error('Uyumsoft sendDocument Error:', error);
      return { success: false, message: this._extractFaultMessage(error) };
    }
  }
}
