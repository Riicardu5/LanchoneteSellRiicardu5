// Testes da lógica pura — rodar com: npm test (não precisa de banco)
import assert from 'node:assert/strict';
import {
  periodRange, summarizeRevenue, calcOrderTotals, buildPixPayload, crc16,
  normalizePhone, isOpenAt, zonedTimeToUtc, validateProductImageUrl,
  MAX_PRODUCT_IMAGE_LENGTH,
} from '../lib/logic.mjs';
import { hashPassword, verifyPassword, hashToken, safeEqual } from '../lib/auth.mjs';

let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log('ok -', name); };
const checkAsync = async (name, fn) => { await fn(); passed++; console.log('ok -', name); };

// total do pedido (servidor, a partir dos preços do banco)
check('total com taxa de entrega', () => {
  const items = [
    { unitPriceCents: 2490, quantity: 2 },
    { unitPriceCents: 700, quantity: 1 },
  ];
  assert.deepEqual(calcOrderTotals(items, 'delivery', 600),
    { subtotalCents: 5680, deliveryFeeCents: 600, totalCents: 6280 });
});
check('retirada não cobra taxa', () => {
  assert.deepEqual(calcOrderTotals([{ unitPriceCents: 1990, quantity: 1 }], 'pickup', 600),
    { subtotalCents: 1990, deliveryFeeCents: 0, totalCents: 1990 });
});

// Pix / CRC16
check('CRC16-CCITT do vetor conhecido "123456789" = 29B1', () => {
  assert.equal(crc16('123456789'), '29B1');
});
check('payload Pix tem estrutura BR Code e CRC válido', () => {
  const payload = buildPixPayload({
    key: 'loja@exemplo.com.br', receiverName: 'Lanche do Zé',
    city: 'Balneário Camboriú', amountCents: 6280,
    txid: 'abc123', description: 'Pedido Lanche do Ze',
  });
  assert.ok(payload.startsWith('000201'));
  assert.ok(payload.includes('0014br.gov.bcb.pix'));
  assert.ok(payload.includes('loja@exemplo.com.br'));
  assert.ok(payload.includes('5303986')); // moeda BRL
  assert.ok(payload.includes('540562.80')); // valor
  assert.ok(payload.includes('5802BR'));
  assert.ok(payload.includes('5912LANCHE DO ZE')); // sem acento, maiúsculas
  assert.ok(payload.includes('6015BALNEARIO CAMBO')); // cidade truncada em 15
  assert.ok(payload.includes('abc123'));
  // últimos 4 = CRC16 de todo o resto (incl. o "6304")
  assert.equal(payload.slice(-4), crc16(payload.slice(0, -4)));
});
check('payload Pix sem descrição e txid sanitizado', () => {
  const payload = buildPixPayload({
    key: '47999999999', receiverName: 'Ze', city: 'BC',
    amountCents: 100, txid: 'pedido-123!@#',
  });
  assert.ok(payload.includes('54041.00'));
  assert.ok(!payload.includes('pedido-123'));
  assert.equal(payload.slice(-4), crc16(payload.slice(0, -4)));
});

// faturamento: períodos
check('período dia', () => {
  assert.deepEqual(periodRange('day', '2026-12-15'), { start: '2026-12-15', end: '2026-12-16' });
});
check('período semana começa na segunda', () => {
  assert.deepEqual(periodRange('week', '2026-12-15'), { start: '2026-12-14', end: '2026-12-21' });
  assert.deepEqual(periodRange('week', '2026-12-20'), { start: '2026-12-14', end: '2026-12-21' });
});
check('período mês (incl. dezembro)', () => {
  assert.deepEqual(periodRange('month', '2026-12-15'), { start: '2026-12-01', end: '2027-01-01' });
  assert.deepEqual(periodRange('month', '2026-02-10'), { start: '2026-02-01', end: '2026-03-01' });
});
check('resumo de faturamento por produto e categoria', () => {
  const r = summarizeRevenue(
    [{ total_cents: 6280 }, { total_cents: 1990 }],
    [
      { name: 'X-Burger da Casa', category_name: 'Lanches', quantity: 2, unit_price_cents: 2490 },
      { name: 'Refrigerante Lata', category_name: 'Bebidas', quantity: 1, unit_price_cents: 700 },
      { name: 'Batata Frita', category_name: 'Porções', quantity: 1, unit_price_cents: 1990 },
    ],
  );
  assert.equal(r.total_cents, 8270);
  assert.equal(r.count, 2);
  assert.equal(r.average_ticket_cents, 4135);
  assert.equal(r.by_product[0].name, 'X-Burger da Casa');
  assert.equal(r.by_product[0].count, 2);
  assert.equal(r.by_category[0].name, 'Lanches');
  assert.deepEqual(summarizeRevenue([]), {
    total_cents: 0, count: 0, average_ticket_cents: 0, by_product: [], by_category: [],
  });
});

// horário de funcionamento (fuso America/Sao_Paulo)
check('aberto/fechado respeita expediente e fuso', () => {
  const hours = { 0: ['16:00', '23:00'], 1: ['10:00', '23:00'], 2: ['10:00', '23:00'],
    3: ['10:00', '23:00'], 4: ['10:00', '23:00'], 5: ['10:00', '23:00'], 6: ['10:00', '23:00'] };
  // 2026-12-16 é quarta
  assert.equal(isOpenAt(hours, zonedTimeToUtc('2026-12-16', 18, 0)), true);
  assert.equal(isOpenAt(hours, zonedTimeToUtc('2026-12-16', 9, 0)), false);
  assert.equal(isOpenAt(hours, zonedTimeToUtc('2026-12-16', 23, 0)), false);
  // 2026-12-20 é domingo: só abre 16h
  assert.equal(isOpenAt(hours, zonedTimeToUtc('2026-12-20', 12, 0)), false);
  assert.equal(isOpenAt(hours, zonedTimeToUtc('2026-12-20', 17, 0)), true);
});

// telefone
check('telefone BR válido normaliza com 55', () => {
  assert.equal(normalizePhone('(47) 99999-9999'), '5547999999999');
  assert.equal(normalizePhone('+55 47 3456-7890'), '554734567890');
  assert.equal(normalizePhone('123'), null);
  assert.equal(normalizePhone('(47) 19999-9999'), null);
});

// foto do produto (URL ou upload guardado no banco)
check('foto vazia e URL http/https são aceitas', () => {
  assert.deepEqual(validateProductImageUrl(''), { ok: true, value: '' });
  assert.deepEqual(validateProductImageUrl(undefined), { ok: true, value: '' });
  const url = 'https://images.unsplash.com/photo-123?w=800';
  assert.deepEqual(validateProductImageUrl(` ${url} `), { ok: true, value: url });
  assert.equal(validateProductImageUrl('javascript:alert(1)').ok, false);
  assert.equal(validateProductImageUrl('https://exemplo.com/foto com espaco.jpg').ok, false);
});
check('data URL de imagem raster é aceita; svg/html são recusados', () => {
  // cabeçalhos reais mínimos de JPEG/PNG/WebP em base64
  const jpeg = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBD';
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ';
  const webp = 'data:image/webp;base64,UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAwA0JaQAA3AA/vuUAAA=';
  for (const img of [jpeg, png, webp]) {
    assert.deepEqual(validateProductImageUrl(img), { ok: true, value: img });
  }
  assert.equal(validateProductImageUrl('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=').ok, false);
  assert.equal(validateProductImageUrl('data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==').ok, false);
  // declarado jpeg mas conteúdo não é jpeg
  assert.equal(validateProductImageUrl('data:image/jpeg;base64,aGVsbG8gd29ybGQ=').ok, false);
});
check('foto enviada acima do limite é recusada com mensagem clara', () => {
  const huge = 'data:image/jpeg;base64,/9j/' + 'A'.repeat(MAX_PRODUCT_IMAGE_LENGTH);
  const result = validateProductImageUrl(huge);
  assert.equal(result.ok, false);
  assert.match(result.error, /muito grande/);
});

// senha / token
await checkAsync('hash de senha verifica e rejeita errada', async () => {
  const stored = await hashPassword('senha-do-dono-123');
  assert.ok(stored.startsWith('scrypt$'));
  assert.equal(await verifyPassword('senha-do-dono-123', stored), true);
  assert.equal(await verifyPassword('outra-senha', stored), false);
  assert.equal(await verifyPassword('senha-do-dono-123', 'lixo'), false);
});
check('hash de token é estável e safeEqual funciona', () => {
  assert.equal(hashToken('abc'), hashToken('abc'));
  assert.notEqual(hashToken('abc'), hashToken('abd'));
  assert.equal(safeEqual('segredo', 'segredo'), true);
  assert.equal(safeEqual('segredo', 'segredx'), false);
  assert.equal(safeEqual('', ''), false);
});

console.log(`\nALL PASS (${passed} testes)`);
