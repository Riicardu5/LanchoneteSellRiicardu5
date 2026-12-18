// Lógica pura (sem banco, sem rede) — compartilhada pela API e pelos testes.

export const TIME_ZONE = 'America/Sao_Paulo';

/** Data (YYYY-MM-DD) de um instante no fuso da loja. */
export function dateStrInZone(date = new Date(), timeZone = TIME_ZONE) {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

/** "2026-12-14" + 9:30 em America/Sao_Paulo -> Date UTC correto. */
export function zonedTimeToUtc(dateStr, hour, minute, timeZone = TIME_ZONE) {
  const [y, m, d] = dateStr.split('-').map(Number);
  let guess = Date.UTC(y, m - 1, d, hour, minute);
  for (let i = 0; i < 2; i++) {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).formatToParts(new Date(guess));
    const p = Object.fromEntries(parts.map((x) => [x.type, Number(x.value)]));
    const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    guess += Date.UTC(y, m - 1, d, hour, minute) - asUtc;
  }
  return new Date(guess);
}

export function weekdayOf(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

export function addDays(dateStr, days) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

/** A loja está aberta neste instante? openingHours: {"0":null,"1":["10:00","23:00"],...} */
export function isOpenAt(openingHours, now = new Date()) {
  const dateStr = dateStrInZone(now);
  const opening = openingHours?.[String(weekdayOf(dateStr))] || null;
  if (!opening) return false;
  const [oh, om] = opening[0].split(':').map(Number);
  const [ch, cm] = opening[1].split(':').map(Number);
  return now >= zonedTimeToUtc(dateStr, oh, om) && now < zonedTimeToUtc(dateStr, ch, cm);
}

/**
 * Intervalo [start, end) em datas locais pra faturamento.
 * period: 'day' | 'week' (segunda a domingo) | 'month'
 */
export function periodRange(period, anchorDateStr) {
  if (period === 'day') return { start: anchorDateStr, end: addDays(anchorDateStr, 1) };
  if (period === 'week') {
    const dow = weekdayOf(anchorDateStr);
    const monday = addDays(anchorDateStr, -((dow + 6) % 7));
    return { start: monday, end: addDays(monday, 7) };
  }
  if (period === 'month') {
    const start = anchorDateStr.slice(0, 8) + '01';
    const [y, m] = anchorDateStr.split('-').map(Number);
    const end = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
    return { start, end };
  }
  throw new Error(`period inválido: ${period}`);
}

/**
 * Total do pedido calculado no servidor a partir dos preços do banco.
 * items: [{unitPriceCents, quantity}] — nunca confiar no total do front.
 */
export function calcOrderTotals(items, fulfillment, deliveryFeeCents) {
  const subtotal = items.reduce((sum, i) => sum + i.unitPriceCents * i.quantity, 0);
  const fee = fulfillment === 'delivery' ? Math.max(0, deliveryFeeCents | 0) : 0;
  return { subtotalCents: subtotal, deliveryFeeCents: fee, totalCents: subtotal + fee };
}

/**
 * Resume faturamento de pedidos concluídos/entregues.
 * orderRows: [{total_cents}] · itemRows: [{name, category_name, quantity, unit_price_cents}]
 */
export function summarizeRevenue(orderRows, itemRows = []) {
  const total = orderRows.reduce((s, r) => s + r.total_cents, 0);
  const byProduct = new Map();
  const byCategory = new Map();
  for (const r of itemRows) {
    const cents = r.unit_price_cents * r.quantity;
    for (const [map, key] of [[byProduct, r.name], [byCategory, r.category_name || 'Sem categoria']]) {
      const cur = map.get(key) || { name: key, count: 0, total_cents: 0 };
      cur.count += r.quantity;
      cur.total_cents += cents;
      map.set(key, cur);
    }
  }
  const sort = (map) => [...map.values()].sort((a, b) => b.total_cents - a.total_cents);
  return {
    total_cents: total,
    count: orderRows.length,
    average_ticket_cents: orderRows.length ? Math.round(total / orderRows.length) : 0,
    by_product: sort(byProduct),
    by_category: sort(byCategory),
  };
}

/** Normaliza telefone BR pra dígitos com DDI 55. Retorna null se inválido. */
export function normalizePhone(raw) {
  let digits = String(raw || '').replace(/\D/g, '');
  if (digits.startsWith('55') && digits.length >= 12) digits = digits.slice(2);
  if (digits.length < 10 || digits.length > 11) return null;
  const ddd = Number(digits.slice(0, 2));
  if (ddd < 11 || ddd > 99) return null;
  if (digits.length === 11 && digits[2] !== '9') return null;
  return '55' + digits;
}

export function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(email || '').trim());
}

// ---------------- foto do produto ----------------

/** Teto do data URL guardado no banco (foto já comprimida no navegador). */
export const MAX_PRODUCT_IMAGE_LENGTH = 600_000;

const IMAGE_SIGNATURES = {
  jpeg: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  png: (b) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47,
  webp: (b) => String.fromCharCode(...b.slice(0, 4)) === 'RIFF'
    && String.fromCharCode(...b.slice(8, 12)) === 'WEBP',
};

/**
 * Valida a foto do produto: vazio, URL http/https ou data URL de imagem
 * raster (jpeg/png/webp) enviada pelo painel e guardada no banco.
 * SVG e outros data: são recusados (SVG pode carregar script).
 * Retorna { ok: true, value } ou { ok: false, error }.
 */
export function validateProductImageUrl(raw) {
  const value = String(raw || '').trim();
  if (!value) return { ok: true, value: '' };

  if (/^https?:\/\//i.test(value)) {
    if (value.length > 1000 || /\s/.test(value)) {
      return { ok: false, error: 'URL da foto inválida. Use um link http/https ou envie a foto pelo painel.' };
    }
    return { ok: true, value };
  }

  const match = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!match) {
    return { ok: false, error: 'Foto inválida. Envie uma imagem pelo painel ou use um link http/https.' };
  }
  if (value.length > MAX_PRODUCT_IMAGE_LENGTH) {
    return { ok: false, error: 'Foto muito grande. Envie de novo pelo painel (ele comprime antes de salvar) ou escolha uma imagem menor.' };
  }
  const base64 = match[2];
  if (base64.length % 4 === 1) {
    return { ok: false, error: 'Foto inválida. Envie a imagem de novo pelo painel.' };
  }
  let head;
  try {
    head = atob(base64.slice(0, 24));
  } catch {
    return { ok: false, error: 'Foto inválida. Envie a imagem de novo pelo painel.' };
  }
  const bytes = [...head].map((c) => c.charCodeAt(0));
  if (!IMAGE_SIGNATURES[match[1]](bytes)) {
    return { ok: false, error: 'Foto inválida. Envie a imagem de novo pelo painel.' };
  }
  return { ok: true, value };
}

// ---------------- Pix (BR Code / EMV) ----------------

/** CRC16-CCITT (0xFFFF, polinômio 0x1021) — o checksum do payload Pix. */
export function crc16(str) {
  let crc = 0xffff;
  for (let i = 0; i < str.length; i++) {
    crc ^= str.charCodeAt(i) << 8;
    for (let bit = 0; bit < 8; bit++) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

const emv = (id, value) => id + String(value.length).padStart(2, '0') + value;

/** Nome/cidade no payload: maiúsculas, sem acento, tamanho limitado pelo padrão. */
function pixText(value, max) {
  return String(value || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toUpperCase().replace(/[^A-Z0-9 ]/g, '').trim().slice(0, max) || 'LOJA';
}

/**
 * Monta o payload Pix copia-e-cola (BR Code) a partir da chave configurada.
 * Não confirma pagamento nenhum: é só a cobrança estática com valor.
 * txid: até 25 caracteres alfanuméricos (usamos parte do id do pedido).
 */
export function buildPixPayload({ key, receiverName, city, amountCents, txid, description }) {
  const merchantAccount = emv('00', 'br.gov.bcb.pix')
    + emv('01', String(key).trim())
    + (description ? emv('02', pixText(description, 40)) : '');
  const amount = (amountCents / 100).toFixed(2);
  const cleanTxid = String(txid || '***').replace(/[^A-Za-z0-9]/g, '').slice(0, 25) || '***';
  const payload = emv('00', '01')
    + emv('26', merchantAccount)
    + emv('52', '0000')
    + emv('53', '986')
    + emv('54', amount)
    + emv('58', 'BR')
    + emv('59', pixText(receiverName, 25))
    + emv('60', pixText(city, 15))
    + emv('62', emv('05', cleanTxid))
    + '6304';
  return payload + crc16(payload);
}
