const API_BASE = import.meta.env.DEV ? 'http://localhost:5000' : '';

async function req<T = any>(path: string, options: RequestInit = {}): Promise<T> {
  const token = localStorage.getItem('token') || '';
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...((options.headers as Record<string, string>) || {})
  };
  const res = await fetch(`${API_BASE}${path}`, { ...options, headers });
  const data = await res.json().catch(() => ({ success: false, message: 'Sunucu yanıtı okunamadı' }));
  if (!res.ok) {
    throw new Error(data?.message || `HTTP ${res.status}`);
  }
  return data;
}

export const demirbasApi = {
  getGruplar: () => req('/api/demirbas/gruplar'),
  createGrup: (body: any) => req('/api/demirbas/gruplar', { method: 'POST', body: JSON.stringify(body) }),
  updateGrup: (id: string, body: any) => req(`/api/demirbas/gruplar/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
  deleteGrup: (id: string) => req(`/api/demirbas/gruplar/${id}`, { method: 'DELETE' }),

  getListe: () => req('/api/demirbas/liste'),
  getDetay: (id: string) => req(`/api/demirbas/${id}`),
  create: (body: any) => req('/api/demirbas/liste', { method: 'POST', body: JSON.stringify(body) }),
  update: (id: string, body: any) => req(`/api/demirbas/liste/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
  remove: (id: string, force = false) => req(`/api/demirbas/liste/${id}${force ? '?force=true' : ''}`, { method: 'DELETE' }),

  getAlisFaturalari: () => req('/api/alis-faturalari'),
  getFaturaSatirlari: (faturaId: string) => req(`/api/demirbas/fatura-satirlari/${faturaId}`),
  faturadanAktar: (body: any) => req('/api/demirbas/faturadan-aktar', { method: 'POST', body: JSON.stringify(body) }),

  excelOnizle: (satirlar: any[]) => req('/api/demirbas/excel-onizle', { method: 'POST', body: JSON.stringify({ satirlar }) }),
  excelAktar: (satirlar: any[]) => req('/api/demirbas/excel-aktar', { method: 'POST', body: JSON.stringify({ satirlar }) }),
  saveGecmisDokum: (id: string, dokum: { yil: number; tutar: number; aciklama?: string }[]) =>
    req(`/api/demirbas/${id}/gecmis-dokum`, { method: 'POST', body: JSON.stringify({ dokum }) }),

  hesaplaAmortisman: (body: { yil: number; ay?: number | null; raporlamaTipi?: 'vergi' | 'finansal'; kaydet?: boolean }) =>
    req('/api/demirbas/amortisman-hesapla', { method: 'POST', body: JSON.stringify(body) }),

  getFisler: () => req('/api/demirbas/fisler'),
  fisOnizle: (body: any) => req('/api/demirbas/fis-onizle', { method: 'POST', body: JSON.stringify(body) }),
  fisOlustur: (body: any) => req('/api/demirbas/fis-olustur', { method: 'POST', body: JSON.stringify(body) }),
  fisOnayla: (id: string) => req(`/api/demirbas/fis/${id}/onayla`, { method: 'POST' }),
  fisIptal: (id: string) => req(`/api/demirbas/fis/${id}/iptal`, { method: 'POST' }),

  eldenCikar: (id: string, body: any) => req(`/api/demirbas/${id}/elden-cikar`, { method: 'POST', body: JSON.stringify(body) }),

  getRapor: (tip: string, yil?: number) =>
    req(`/api/demirbas/raporlar?tip=${encodeURIComponent(tip)}${yil ? `&yil=${yil}` : ''}`)
};
