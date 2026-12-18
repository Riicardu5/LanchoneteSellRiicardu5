// API do site da lanchonete — Netlify Function + Neon Postgres.
// A connection string vive SÓ na env DATABASE_URL (nunca no front/código).
import { neon } from '@neondatabase/serverless';
import QRCode from 'qrcode';
import { createHash, randomUUID } from 'node:crypto';
import {
  periodRange, summarizeRevenue, calcOrderTotals, buildPixPayload,
  normalizePhone, isValidEmail, dateStrInZone, isOpenAt, TIME_ZONE,
} from '../../lib/logic.mjs';
import { hashPassword, verifyPassword, newSessionToken, hashToken, safeEqual } from '../../lib/auth.mjs';

const DEFAULT_SLUG = process.env.SHOP_SLUG || 'lanche-do-ze';
const SESSION_DAYS = 30;
const ORDER_STATUSES = ['received', 'preparing', 'ready', 'delivered', 'completed', 'cancelled'];

let _sql = null;
function db() {
  if (!process.env.DATABASE_URL) throw Object.assign(new Error('DATABASE_URL não configurada'), { status: 500, code: 'config' });
  if (!_sql) _sql = neon(process.env.DATABASE_URL);
  return _sql;
}

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extraHeaders },
  });
}
function fail(status, message) {
  return json({ error: message }, status);
}

function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.get('cookie') || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function sessionCookie(token, maxAgeSec) {
  return `session=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSec}`;
}
function clientIp(req) {
  return req.headers.get('x-nf-client-connection-ip')
    || (req.headers.get('x-forwarded-for') || '').split(',')[0].trim()
    || 'unknown';
}
const ipHash = (req) => createHash('sha256').update(clientIp(req)).digest('hex');

async function getShop(sql, slug) {
  const [shop] = await sql`SELECT * FROM shops WHERE slug = ${slug || DEFAULT_SLUG}`;
  return shop || null;
}

async function requireOwner(req, sql) {
  const token = parseCookies(req).session;
  if (!token) return null;
  const [row] = await sql`
    SELECT o.id AS owner_id, o.shop_id, o.name, o.email, s.slug AS shop_slug
    FROM sessions se
    JOIN owners o ON o.id = se.owner_id
    JOIN shops s ON s.id = o.shop_id
    WHERE se.token_hash = ${hashToken(token)} AND se.expires_at > now()`;
  return row || null;
}

async function createSession(sql, ownerId) {
  const token = newSessionToken();
  const expires = new Date(Date.now() + SESSION_DAYS * 86400000);
  await sql`INSERT INTO sessions (owner_id, token_hash, expires_at) VALUES (${ownerId}, ${hashToken(token)}, ${expires.toISOString()})`;
  await sql`DELETE FROM sessions WHERE owner_id = ${ownerId} AND expires_at <= now()`;
  return token;
}

const productOut = (p) => ({
  id: p.id, categoryId: p.category_id, name: p.name, description: p.description,
  priceCents: p.price_cents, active: p.active, imageUrl: p.image_url || '',
});

async function shopBundle(sql, slug) {
  const shop = await getShop(sql, slug);
  if (!shop) return null;
  const categories = await sql`SELECT * FROM categories WHERE shop_id = ${shop.id} AND active ORDER BY sort_order, name`;
  const products = await sql`SELECT * FROM products WHERE shop_id = ${shop.id} AND active ORDER BY sort_order, name`;
  return { shop, categories, products };
}

const publicShop = ({ shop, categories, products }) => ({
  shop: {
    slug: shop.slug, name: shop.name, address: shop.address,
    whatsapp: shop.whatsapp, instagram: shop.instagram,
    openingHours: shop.opening_hours, openNow: isOpenAt(shop.opening_hours),
    deliveryFeeCents: shop.delivery_fee_cents, minOrderCents: shop.min_order_cents,
    pixEnabled: shop.pix_enabled,
  },
  categories: categories.map((c) => ({
    id: c.id, name: c.name,
    products: products.filter((p) => p.category_id === c.id).map(productOut),
  })),
  // produtos sem categoria ativa caem aqui pra não sumirem do cardápio
  uncategorized: products
    .filter((p) => !categories.some((c) => c.id === p.category_id)).map(productOut),
});

// ---------------- Pix ----------------

/** Payload + QR do pedido. Só gera; NÃO confirma pagamento (sem webhook). */
async function pixForOrder(shop, order) {
  const payload = buildPixPayload({
    key: shop.pix_key,
    receiverName: shop.pix_receiver_name,
    city: shop.pix_city,
    amountCents: order.total_cents,
    txid: order.id.replace(/-/g, '').slice(0, 25),
    description: `Pedido ${shop.name}`,
  });
  const qrDataUrl = await QRCode.toDataURL(payload, { width: 320, margin: 1 });
  return { payload, qrDataUrl, amountCents: order.total_cents };
}

// ---------------- rotas públicas ----------------

async function handleCreateOrder(req, sql, body) {
  const bundle = await shopBundle(sql, body.slug);
  if (!bundle) return fail(404, 'Loja não encontrada.');
  const { shop } = bundle;

  const name = String(body.customerName || '').trim();
  const phone = normalizePhone(body.customerPhone);
  if (name.length < 2) return fail(400, 'Informe seu nome.');
  if (!phone) return fail(400, 'Informe um WhatsApp válido com DDD.');
  if (!isOpenAt(shop.opening_hours)) {
    return fail(400, 'A lanchonete está fechada agora. Confira os horários de funcionamento.');
  }

  const fulfillment = body.fulfillment === 'delivery' ? 'delivery' : 'pickup';
  const address = String(body.address || '').trim().slice(0, 300);
  if (fulfillment === 'delivery' && address.length < 8) {
    return fail(400, 'Informe o endereço completo pra entrega.');
  }

  const paymentMethod = ['pix', 'cash', 'card'].includes(body.paymentMethod)
    ? body.paymentMethod : 'cash';
  if (paymentMethod === 'pix' && !shop.pix_enabled) {
    return fail(400, 'Pix não está habilitado nesta loja.');
  }

  // Itens: valida contra o cardápio do banco e funde duplicados iguais.
  const rawItems = Array.isArray(body.items) ? body.items : [];
  if (!rawItems.length || rawItems.length > 50) return fail(400, 'Seu carrinho está vazio.');
  const merged = new Map();
  for (const raw of rawItems) {
    const product = bundle.products.find((p) => p.id === raw.productId);
    if (!product) return fail(400, 'Um item do carrinho não está mais no cardápio. Atualize a página.');
    const quantity = Number(raw.quantity);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 20) {
      return fail(400, 'Quantidade inválida em um item do carrinho.');
    }
    const notes = String(raw.notes || '').trim().slice(0, 200);
    const key = `${product.id}|${notes}`;
    const cur = merged.get(key) || { product, quantity: 0, notes };
    cur.quantity += quantity;
    if (cur.quantity > 20) return fail(400, 'Quantidade máxima por item é 20.');
    merged.set(key, cur);
  }
  const items = [...merged.values()];
  const categoryName = (id) => bundle.categories.find((c) => c.id === id)?.name || '';

  // Total calculado no servidor, com preços do banco.
  const totals = calcOrderTotals(
    items.map((i) => ({ unitPriceCents: i.product.price_cents, quantity: i.quantity })),
    fulfillment, shop.delivery_fee_cents,
  );
  if (totals.subtotalCents < shop.min_order_cents) {
    return fail(400, `Pedido mínimo de R$ ${(shop.min_order_cents / 100).toFixed(2).replace('.', ',')} (sem a taxa de entrega).`);
  }

  let changeFor = null;
  if (paymentMethod === 'cash' && body.changeForCents != null && body.changeForCents !== '') {
    changeFor = Number(body.changeForCents);
    if (!Number.isInteger(changeFor) || changeFor < totals.totalCents) {
      return fail(400, 'O valor pra troco precisa ser maior ou igual ao total.');
    }
  }

  // Anti-abuso simples: teto de pedidos recentes por telefone e por IP.
  const hash = ipHash(req);
  const [{ phone_count, ip_count }] = await sql`
    SELECT
      count(*) FILTER (WHERE customer_phone = ${phone})::int AS phone_count,
      count(*) FILTER (WHERE ip_hash = ${hash})::int AS ip_count
    FROM orders
    WHERE shop_id = ${shop.id} AND created_at > now() - interval '1 hour'`;
  if (phone_count >= 5 || ip_count >= 20) {
    return fail(429, 'Muitos pedidos seguidos. Tente de novo daqui a pouco.');
  }

  const orderId = randomUUID();
  const queries = [
    sql`
      INSERT INTO orders
        (id, shop_id, customer_name, customer_phone, fulfillment, address, notes,
         payment_method, subtotal_cents, delivery_fee_cents, total_cents,
         change_for_cents, ip_hash)
      VALUES (${orderId}, ${shop.id}, ${name}, ${phone}, ${fulfillment}, ${address},
              ${String(body.notes || '').slice(0, 500)}, ${paymentMethod},
              ${totals.subtotalCents}, ${totals.deliveryFeeCents}, ${totals.totalCents},
              ${changeFor}, ${hash})`,
    ...items.map((i) => sql`
      INSERT INTO order_items
        (order_id, product_id, name, category_name, unit_price_cents, quantity, notes)
      VALUES (${orderId}, ${i.product.id}, ${i.product.name},
              ${categoryName(i.product.category_id)}, ${i.product.price_cents},
              ${i.quantity}, ${i.notes})`),
  ];
  await sql.transaction(queries);

  const order = {
    id: orderId, status: 'received', paymentMethod, paymentStatus: 'pending',
    fulfillment, ...totals,
    items: items.map((i) => ({
      name: i.product.name, quantity: i.quantity, notes: i.notes,
      unitPriceCents: i.product.price_cents,
    })),
  };
  const pix = paymentMethod === 'pix'
    ? await pixForOrder(shop, { id: orderId, total_cents: totals.totalCents })
    : null;
  return json({ order, pix }, 201);
}

async function handleOrderPix(sql, orderId) {
  const [row] = await sql`
    SELECT o.id, o.total_cents, o.status, o.payment_method, o.payment_status,
           s.pix_enabled, s.pix_key, s.pix_receiver_name, s.pix_city, s.name AS shop_name
    FROM orders o JOIN shops s ON s.id = o.shop_id WHERE o.id = ${orderId}`;
  if (!row || row.payment_method !== 'pix' || !row.pix_enabled || row.status === 'cancelled') {
    return fail(404, 'Pix não disponível pra este pedido.');
  }
  const pix = await pixForOrder(
    { pix_key: row.pix_key, pix_receiver_name: row.pix_receiver_name, pix_city: row.pix_city, name: row.shop_name },
    row,
  );
  return json({ pix, paymentStatus: row.payment_status });
}

// ---------------- auth do dono ----------------

async function handleSetup(sql, body) {
  const shop = await getShop(sql, body.slug);
  if (!shop) return fail(404, 'Loja não encontrada.');
  if (!process.env.SETUP_TOKEN || !safeEqual(body.setupToken, process.env.SETUP_TOKEN)) {
    return fail(403, 'Token de configuração inválido.');
  }
  const [{ count }] = await sql`SELECT count(*)::int AS count FROM owners WHERE shop_id = ${shop.id}`;
  if (count > 0) return fail(409, 'O dono desta loja já foi cadastrado. Use o login.');
  const email = String(body.email || '').trim().toLowerCase();
  const password = String(body.password || '');
  if (!isValidEmail(email)) return fail(400, 'E-mail inválido.');
  if (password.length < 8) return fail(400, 'A senha precisa de pelo menos 8 caracteres.');
  const [owner] = await sql`
    INSERT INTO owners (shop_id, name, email, password_hash)
    VALUES (${shop.id}, ${String(body.name || '').slice(0, 120)}, ${email}, ${await hashPassword(password)})
    RETURNING id, name, email`;
  const token = await createSession(sql, owner.id);
  return json({ owner: { name: owner.name, email: owner.email } }, 201,
    { 'set-cookie': sessionCookie(token, SESSION_DAYS * 86400) });
}

async function handleLogin(sql, body) {
  const email = String(body.email || '').trim().toLowerCase();
  const [owner] = await sql`SELECT * FROM owners WHERE email = ${email}`;
  if (!owner || !(await verifyPassword(String(body.password || ''), owner.password_hash))) {
    return fail(401, 'E-mail ou senha incorretos.');
  }
  const token = await createSession(sql, owner.id);
  return json({ owner: { name: owner.name, email: owner.email } }, 200,
    { 'set-cookie': sessionCookie(token, SESSION_DAYS * 86400) });
}

// ---------------- rotas do dono ----------------

async function ownerOrders(sql, owner, url) {
  const filter = url.searchParams.get('filter') || 'active';
  const today = dateStrInZone();
  let rows;
  if (filter === 'today') {
    rows = await sql`
      SELECT * FROM orders WHERE shop_id = ${owner.shop_id}
        AND created_at >= (${today}::timestamp AT TIME ZONE ${TIME_ZONE})
        AND created_at < ((${today}::date + 1)::timestamp AT TIME ZONE ${TIME_ZONE})
      ORDER BY created_at DESC LIMIT 200`;
  } else if (filter === 'all') {
    rows = await sql`
      SELECT * FROM orders WHERE shop_id = ${owner.shop_id}
      ORDER BY created_at DESC LIMIT 200`;
  } else {
    rows = await sql`
      SELECT * FROM orders WHERE shop_id = ${owner.shop_id}
        AND status NOT IN ('completed','cancelled')
      ORDER BY created_at ASC LIMIT 200`;
  }
  const ids = rows.map((r) => r.id);
  const items = ids.length
    ? await sql`SELECT * FROM order_items WHERE order_id = ANY(${ids}::uuid[]) ORDER BY name`
    : [];
  return json({
    orders: rows.map((o) => ({
      id: o.id, customerName: o.customer_name, customerPhone: o.customer_phone,
      fulfillment: o.fulfillment, address: o.address, notes: o.notes,
      status: o.status, paymentMethod: o.payment_method, paymentStatus: o.payment_status,
      subtotalCents: o.subtotal_cents, deliveryFeeCents: o.delivery_fee_cents,
      totalCents: o.total_cents, changeForCents: o.change_for_cents,
      createdAt: o.created_at, completedAt: o.completed_at,
      items: items.filter((i) => i.order_id === o.id).map((i) => ({
        name: i.name, categoryName: i.category_name, quantity: i.quantity,
        unitPriceCents: i.unit_price_cents, notes: i.notes,
      })),
    })),
  });
}

async function ownerRevenue(sql, owner, url) {
  const period = url.searchParams.get('period') || 'month';
  const anchor = /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get('date') || '')
    ? url.searchParams.get('date') : dateStrInZone();
  let range;
  try { range = periodRange(period, anchor); } catch { return fail(400, 'Período inválido.'); }
  // Faturamento conta pela data da conclusão/entrega (quando o dinheiro entrou).
  const orderRows = await sql`
    SELECT id, total_cents FROM orders
    WHERE shop_id = ${owner.shop_id} AND status IN ('delivered','completed')
      AND COALESCE(completed_at, created_at) >= (${range.start}::timestamp AT TIME ZONE ${TIME_ZONE})
      AND COALESCE(completed_at, created_at) < (${range.end}::timestamp AT TIME ZONE ${TIME_ZONE})`;
  const ids = orderRows.map((r) => r.id);
  const itemRows = ids.length
    ? await sql`SELECT name, category_name, quantity, unit_price_cents
                FROM order_items WHERE order_id = ANY(${ids}::uuid[])`
    : [];
  return json({ period, range, ...summarizeRevenue(orderRows, itemRows) });
}

function validOpeningHours(value) {
  if (!value || typeof value !== 'object') return null;
  const out = {};
  for (let d = 0; d <= 6; d++) {
    const v = value[String(d)];
    if (v === null || v === undefined) { out[String(d)] = null; continue; }
    if (!Array.isArray(v) || v.length !== 2 || !v.every((t) => /^\d{2}:\d{2}$/.test(t)) || v[0] >= v[1]) return null;
    out[String(d)] = v;
  }
  return out;
}

async function ownerCatalog(sql, owner) {
  const shop = await getShop(sql, owner.shop_slug);
  const categories = await sql`SELECT * FROM categories WHERE shop_id = ${owner.shop_id} ORDER BY sort_order, name`;
  const products = await sql`SELECT * FROM products WHERE shop_id = ${owner.shop_id} ORDER BY sort_order, name`;
  return json({
    shop: {
      name: shop.name, address: shop.address, whatsapp: shop.whatsapp,
      instagram: shop.instagram, openingHours: shop.opening_hours,
      deliveryFeeCents: shop.delivery_fee_cents, minOrderCents: shop.min_order_cents,
      pixEnabled: shop.pix_enabled, pixKey: shop.pix_key,
      pixReceiverName: shop.pix_receiver_name, pixCity: shop.pix_city,
    },
    categories: categories.map((c) => ({ id: c.id, name: c.name, active: c.active, sortOrder: c.sort_order })),
    products: products.map((p) => ({ ...productOut(p), sortOrder: p.sort_order })),
  });
}

async function ownerCrud(sql, owner, kind, method, id, body) {
  const isProduct = kind === 'products';
  if (method === 'POST' || method === 'PUT') {
    const name = String(body.name || '').trim();
    if (name.length < 2) return fail(400, 'Informe o nome.');
    const sortOrder = Number.isInteger(Number(body.sortOrder)) ? Number(body.sortOrder) : 0;
    if (!isProduct) {
      if (method === 'POST') {
        const [row] = await sql`
          INSERT INTO categories (shop_id, name, sort_order)
          VALUES (${owner.shop_id}, ${name}, ${sortOrder}) RETURNING id`;
        return json({ id: row.id }, 201);
      }
      const rows = await sql`
        UPDATE categories SET name = ${name}, sort_order = ${sortOrder}, active = ${body.active !== false}
        WHERE id = ${id} AND shop_id = ${owner.shop_id} RETURNING id`;
      return rows.length ? json({ ok: true }) : fail(404, 'Categoria não encontrada.');
    }
    const imageUrl = String(body.imageUrl || '').trim();
    if (imageUrl && (imageUrl.length > 1000 || !/^https?:\/\/[^\s]+$/i.test(imageUrl))) {
      return fail(400, 'URL da foto inválida. Use um link http/https ou deixe vazio.');
    }
    const price = Number(body.priceCents);
    if (!Number.isInteger(price) || price < 0) return fail(400, 'Preço inválido.');
    let categoryId = body.categoryId || null;
    if (categoryId) {
      const [cat] = await sql`SELECT id FROM categories WHERE id = ${categoryId} AND shop_id = ${owner.shop_id}`;
      if (!cat) return fail(400, 'Categoria inválida.');
    }
    if (method === 'POST') {
      const [row] = await sql`
        INSERT INTO products (shop_id, category_id, name, description, price_cents, sort_order, image_url)
        VALUES (${owner.shop_id}, ${categoryId}, ${name},
                ${String(body.description || '').slice(0, 300)}, ${price}, ${sortOrder}, ${imageUrl})
        RETURNING id`;
      return json({ id: row.id }, 201);
    }
    const rows = await sql`
      UPDATE products SET category_id = ${categoryId}, name = ${name},
        description = ${String(body.description || '').slice(0, 300)},
        price_cents = ${price}, sort_order = ${sortOrder}, active = ${body.active !== false},
        image_url = ${imageUrl}
      WHERE id = ${id} AND shop_id = ${owner.shop_id} RETURNING id`;
    return rows.length ? json({ ok: true }) : fail(404, 'Produto não encontrado.');
  }
  if (method === 'DELETE') {
    // Soft delete: pedidos antigos e faturamento continuam íntegros.
    const rows = isProduct
      ? await sql`UPDATE products SET active = false WHERE id = ${id} AND shop_id = ${owner.shop_id} RETURNING id`
      : await sql`UPDATE categories SET active = false WHERE id = ${id} AND shop_id = ${owner.shop_id} RETURNING id`;
    return rows.length ? json({ ok: true }) : fail(404, 'Registro não encontrado.');
  }
  return fail(405, 'Método não suportado.');
}

async function ownerUpdateShop(sql, owner, body) {
  const hours = validOpeningHours(body.openingHours);
  if (!hours) return fail(400, 'Horários de funcionamento inválidos.');
  const name = String(body.name || '').trim();
  if (name.length < 2) return fail(400, 'Informe o nome da loja.');
  const deliveryFee = Number(body.deliveryFeeCents);
  const minOrder = Number(body.minOrderCents);
  if (!Number.isInteger(deliveryFee) || deliveryFee < 0) return fail(400, 'Taxa de entrega inválida.');
  if (!Number.isInteger(minOrder) || minOrder < 0) return fail(400, 'Pedido mínimo inválido.');
  const pixEnabled = body.pixEnabled === true;
  const pixKey = String(body.pixKey || '').trim().slice(0, 140);
  const pixName = String(body.pixReceiverName || '').trim().slice(0, 80);
  const pixCity = String(body.pixCity || '').trim().slice(0, 60);
  if (pixEnabled && (!pixKey || !pixName || !pixCity)) {
    return fail(400, 'Pra ligar o Pix, preencha chave, nome do recebedor e cidade.');
  }
  await sql`
    UPDATE shops SET name = ${name}, address = ${String(body.address || '').slice(0, 300)},
      whatsapp = ${normalizePhone(body.whatsapp) || String(body.whatsapp || '').replace(/\D/g, '')},
      instagram = ${String(body.instagram || '').slice(0, 80)},
      opening_hours = ${JSON.stringify(hours)}::jsonb,
      delivery_fee_cents = ${deliveryFee}, min_order_cents = ${minOrder},
      pix_enabled = ${pixEnabled}, pix_key = ${pixKey},
      pix_receiver_name = ${pixName}, pix_city = ${pixCity}
    WHERE id = ${owner.shop_id}`;
  return json({ ok: true });
}

// ---------------- roteador ----------------

export default async function handler(req) {
  const url = new URL(req.url);
  const path = url.pathname.replace(/^\/(?:\.netlify\/functions\/api|api)/, '') || '/';
  const method = req.method;
  let body = {};
  if (method !== 'GET' && method !== 'DELETE') {
    try { body = await req.json(); } catch { body = {}; }
  }

  try {
    const sql = db();

    if (method === 'GET' && path === '/shop') {
      const bundle = await shopBundle(sql, url.searchParams.get('slug'));
      return bundle ? json(publicShop(bundle)) : fail(404, 'Loja não encontrada.');
    }
    if (method === 'POST' && path === '/orders') return await handleCreateOrder(req, sql, body);
    const pixMatch = path.match(/^\/orders\/([0-9a-f-]{36})\/pix$/);
    if (method === 'GET' && pixMatch) return await handleOrderPix(sql, pixMatch[1]);

    if (method === 'GET' && path === '/auth/setup-status') {
      const shop = await getShop(sql, url.searchParams.get('slug'));
      if (!shop) return fail(404, 'Loja não encontrada.');
      const [{ count }] = await sql`SELECT count(*)::int AS count FROM owners WHERE shop_id = ${shop.id}`;
      return json({ needsSetup: count === 0 });
    }
    if (method === 'POST' && path === '/auth/setup') return await handleSetup(sql, body);
    if (method === 'POST' && path === '/auth/login') return await handleLogin(sql, body);
    if (method === 'POST' && path === '/auth/logout') {
      const token = parseCookies(req).session;
      if (token) await sql`DELETE FROM sessions WHERE token_hash = ${hashToken(token)}`;
      return json({ ok: true }, 200, { 'set-cookie': sessionCookie('', 0) });
    }
    if (method === 'GET' && path === '/auth/me') {
      const owner = await requireOwner(req, sql);
      return owner ? json({ owner: { name: owner.name, email: owner.email, shopSlug: owner.shop_slug } })
        : fail(401, 'Não logado.');
    }

    if (path.startsWith('/owner/')) {
      const owner = await requireOwner(req, sql);
      if (!owner) return fail(401, 'Faça login como dono pra continuar.');

      if (method === 'GET' && path === '/owner/orders') return await ownerOrders(sql, owner, url);
      if (method === 'GET' && path === '/owner/revenue') return await ownerRevenue(sql, owner, url);
      if (method === 'GET' && path === '/owner/catalog') return await ownerCatalog(sql, owner);
      if (method === 'PUT' && path === '/owner/shop') return await ownerUpdateShop(sql, owner, body);

      const orderMatch = path.match(/^\/owner\/orders\/([0-9a-f-]{36})$/);
      if (method === 'PATCH' && orderMatch) {
        const status = body.status;
        if (!ORDER_STATUSES.includes(status)) return fail(400, 'Status inválido.');
        const rows = await sql`
          UPDATE orders SET status = ${status}, updated_at = now(),
            completed_at = CASE WHEN ${status}::text IN ('delivered','completed')
                                THEN COALESCE(completed_at, now())
                                ELSE NULL END
          WHERE id = ${orderMatch[1]} AND shop_id = ${owner.shop_id} RETURNING id`;
        return rows.length ? json({ ok: true }) : fail(404, 'Pedido não encontrado.');
      }
      const payMatch = path.match(/^\/owner\/orders\/([0-9a-f-]{36})\/payment$/);
      if (method === 'PATCH' && payMatch) {
        const paymentStatus = body.paymentStatus;
        if (!['pending', 'paid'].includes(paymentStatus)) return fail(400, 'Status de pagamento inválido.');
        const rows = await sql`
          UPDATE orders SET payment_status = ${paymentStatus}, updated_at = now()
          WHERE id = ${payMatch[1]} AND shop_id = ${owner.shop_id} RETURNING id`;
        return rows.length ? json({ ok: true }) : fail(404, 'Pedido não encontrado.');
      }

      const crudMatch = path.match(/^\/owner\/(products|categories)(?:\/([0-9a-f-]{36}))?$/);
      if (crudMatch) return await ownerCrud(sql, owner, crudMatch[1], method, crudMatch[2], body);
    }

    return fail(404, 'Rota não encontrada.');
  } catch (err) {
    console.error('api error', err);
    return fail(err?.status || 500, err?.code === 'config'
      ? 'Servidor ainda não configurado (falta DATABASE_URL).'
      : 'Algo deu errado no servidor. Tente de novo.');
  }
}
