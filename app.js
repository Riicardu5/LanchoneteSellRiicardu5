/* ============================================================
   Lanche do Zé (público) — cardápio, carrinho e checkout via /api.
   Página pública: só cardápio, carrinho e checkout.
   ============================================================ */
'use strict';

const SLUG = new URLSearchParams(location.search).get('loja') || 'lanche-do-ze';
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const state = {
  shop: null, categories: [], products: new Map(),
  cart: new Map(), // chave productId|notes -> {productId, quantity, notes}
  fulfillment: 'pickup', payment: 'cash',
};

const money = (cents) => (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function api(path, options = {}) {
  const res = await fetch(path, {
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Algo deu errado. Tente de novo.');
  return data;
}

// ---------------- carregamento ----------------

async function loadShop() {
  const data = await api(`/api/shop?slug=${encodeURIComponent(SLUG)}`);
  state.shop = data.shop;
  state.categories = data.categories;
  state.products = new Map();
  for (const c of data.categories) for (const p of c.products) state.products.set(p.id, p);
  for (const p of data.uncategorized || []) state.products.set(p.id, p);
  renderShop(data);
  renderMenu(data);
  renderCart();
}

function hoursText(opening) {
  return opening ? `${opening[0].replace(':00', 'h')} às ${opening[1].replace(':00', 'h')}` : 'Fechado';
}

function renderShop(data) {
  const shop = data.shop;
  $$('[data-shop-name]').forEach((el) => { el.textContent = shop.name; });
  document.title = `${shop.name} — Lanchonete`;
  $('[data-shop-address]').textContent = shop.address;
  $('[data-shop-instagram]').textContent = shop.instagram;
  $('[data-hours-weekday]').textContent = hoursText(shop.openingHours['1']);
  $('[data-hours-sunday]').textContent = hoursText(shop.openingHours['0']);
  $('[data-delivery-fee]').textContent = money(shop.deliveryFeeCents);
  $('#open-badge').textContent = shop.openNow ? '🟢 Aberto agora — pode pedir' : '🔴 Fechado agora — confira os horários';
  $('#delivery-option-note').textContent = `Levamos até você · taxa de ${money(shop.deliveryFeeCents)}.`;
  if (shop.minOrderCents > 0) {
    $('#min-order-note').textContent =
      `Pedido mínimo de ${money(shop.minOrderCents)} (sem a taxa de entrega). Confira os itens e envie — a gente confirma pelo WhatsApp.`;
  }
  $('#payment-pix').hidden = !shop.pixEnabled;
  $('#maps-link').href = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(shop.address)}`;
  $('#whatsapp-link').href = `https://wa.me/${shop.whatsapp}`;
  const days = ['Domingo', 'Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado'];
  $('#hours-list').innerHTML = days.map((label, d) =>
    `<li><span>${label}</span><strong>${hoursText(shop.openingHours[String(d)])}</strong></li>`).join('');
}

function productCard(p) {
  const photo = p.imageUrl
    ? `<img class="product-photo" src="${esc(p.imageUrl)}" alt="${esc(p.name)}" loading="lazy" onerror="this.outerHTML='<div class=\'product-photo product-photo-empty\' aria-hidden=\'true\'>🍔</div>'" />`
    : `<div class="product-photo product-photo-empty" aria-hidden="true">🍔</div>`;
  return `<article class="card product-card">
    ${photo}
    <h3>${esc(p.name)}</h3>
    <p>${esc(p.description)}</p>
    <div class="card-meta"><span class="price">${money(p.priceCents)}</span></div>
    <button class="btn btn-small" type="button" data-add="${p.id}">Adicionar</button>
  </article>`;
}

function renderMenu(data) {
  const sections = data.categories
    .filter((c) => c.products.length)
    .map((c) => `<div class="menu-category" id="cat-${c.id}">
        <h3 class="menu-category-title">${esc(c.name)}</h3>
        <div class="cards-grid">${c.products.map(productCard).join('')}</div>
      </div>`);
  if (data.uncategorized?.length) {
    sections.push(`<div class="menu-category"><h3 class="menu-category-title">Outros</h3>
      <div class="cards-grid">${data.uncategorized.map(productCard).join('')}</div></div>`);
  }
  $('#menu').innerHTML = sections.join('');
  $('#menu-empty').hidden = sections.length > 0;
  $('#category-chips').innerHTML = data.categories
    .filter((c) => c.products.length)
    .map((c) => `<a class="chip" href="#cat-${c.id}">${esc(c.name)}</a>`).join('');
  $$('[data-add]').forEach((btn) => btn.addEventListener('click', () => addToCart(btn.dataset.add)));
}

// ---------------- carrinho ----------------

function addToCart(productId) {
  const key = `${productId}|`;
  const cur = state.cart.get(key) || { productId, quantity: 0, notes: '' };
  cur.quantity = Math.min(20, cur.quantity + 1);
  state.cart.set(key, cur);
  renderCart();
}

function cartItems() {
  return [...state.cart.entries()].map(([key, item]) => ({
    key, ...item, product: state.products.get(item.productId),
  })).filter((i) => i.product);
}

function cartTotals() {
  const subtotal = cartItems().reduce((s, i) => s + i.product.priceCents * i.quantity, 0);
  const fee = state.fulfillment === 'delivery' ? (state.shop?.deliveryFeeCents || 0) : 0;
  return { subtotal, fee, total: subtotal + fee };
}

function renderCart() {
  const items = cartItems();
  const count = items.reduce((s, i) => s + i.quantity, 0);
  const { subtotal, fee, total } = cartTotals();

  $('#cart-empty').hidden = items.length > 0;
  $('#cart-area').hidden = items.length === 0;
  $('#nav-cart').textContent = count ? `Meu pedido (${count})` : 'Meu pedido';
  const bar = $('#cart-bar');
  bar.hidden = count === 0;
  $('#cart-bar-count').textContent = `${count} ${count === 1 ? 'item' : 'itens'}`;
  $('#cart-bar-total').textContent = money(total);

  $('#cart-list').innerHTML = items.map((i) => `<li class="cart-item">
      <div class="cart-item-main">
        <strong>${esc(i.product.name)}</strong>
        <span class="duration">${money(i.product.priceCents)} cada</span>
        <input class="cart-notes" type="text" placeholder="Observação (ex.: sem cebola)"
               value="${esc(i.notes)}" data-notes="${esc(i.key)}" aria-label="Observação do item" />
      </div>
      <div class="qty-control">
        <button type="button" data-dec="${esc(i.key)}" aria-label="Diminuir">−</button>
        <span>${i.quantity}</span>
        <button type="button" data-inc="${esc(i.key)}" aria-label="Aumentar">+</button>
      </div>
      <strong class="cart-item-total">${money(i.product.priceCents * i.quantity)}</strong>
      <button type="button" class="btn btn-ghost btn-small" data-remove="${esc(i.key)}">Remover</button>
    </li>`).join('');

  $('#cart-totals').innerHTML = `
    <div class="hero-card-row"><span>Subtotal</span><strong>${money(subtotal)}</strong></div>
    ${state.fulfillment === 'delivery'
      ? `<div class="hero-card-row"><span>Taxa de entrega</span><strong>${money(fee)}</strong></div>` : ''}
    <div class="hero-card-row cart-grand-total"><span>Total</span><strong>${money(total)}</strong></div>`;

  $$('[data-inc]').forEach((b) => b.addEventListener('click', () => changeQty(b.dataset.inc, 1)));
  $$('[data-dec]').forEach((b) => b.addEventListener('click', () => changeQty(b.dataset.dec, -1)));
  $$('[data-remove]').forEach((b) => b.addEventListener('click', () => {
    state.cart.delete(b.dataset.remove); renderCart();
  }));
  $$('[data-notes]').forEach((input) => input.addEventListener('change', () => {
    const item = state.cart.get(input.dataset.notes);
    if (!item) return;
    state.cart.delete(input.dataset.notes);
    const notes = input.value.trim().slice(0, 200);
    const key = `${item.productId}|${notes}`;
    const cur = state.cart.get(key) || { productId: item.productId, quantity: 0, notes };
    cur.quantity = Math.min(20, cur.quantity + item.quantity);
    state.cart.set(key, cur);
    renderCart();
  }));
}

function changeQty(key, delta) {
  const item = state.cart.get(key);
  if (!item) return;
  item.quantity += delta;
  if (item.quantity <= 0) state.cart.delete(key);
  else item.quantity = Math.min(20, item.quantity);
  renderCart();
}

// ---------------- checkout ----------------

function bindCheckout() {
  $$('[data-fulfillment]').forEach((btn) => btn.addEventListener('click', () => {
    state.fulfillment = btn.dataset.fulfillment;
    $$('[data-fulfillment]').forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
    $('#address-field').hidden = state.fulfillment !== 'delivery';
    renderCart();
  }));
  $$('[data-payment]').forEach((btn) => btn.addEventListener('click', () => {
    state.payment = btn.dataset.payment;
    $$('[data-payment]').forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
    $('#change-field').hidden = state.payment !== 'cash';
  }));

  $('#checkout-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('#checkout-error');
    const submit = $('#submit-order');
    err.hidden = true;
    submit.disabled = true;
    submit.textContent = 'Enviando…';
    try {
      const changeRaw = $('#change-for').value;
      const data = await api('/api/orders', {
        method: 'POST',
        body: {
          slug: SLUG,
          customerName: $('#customer-name').value,
          customerPhone: $('#customer-phone').value,
          fulfillment: state.fulfillment,
          address: $('#customer-address').value,
          paymentMethod: state.payment,
          changeForCents: state.payment === 'cash' && changeRaw
            ? Math.round(Number(changeRaw) * 100) : null,
          notes: $('#order-notes').value,
          items: cartItems().map((i) => ({
            productId: i.productId, quantity: i.quantity, notes: i.notes,
          })),
        },
      });
      showOrderDone(data);
    } catch (error) {
      err.textContent = error.message;
      err.hidden = false;
    } finally {
      submit.disabled = false;
      submit.textContent = 'Enviar pedido';
    }
  });

  $('#copy-pix').addEventListener('click', async () => {
    const payload = $('#pix-payload');
    try {
      await navigator.clipboard.writeText(payload.value);
      $('#copy-pix').textContent = 'Copiado!';
    } catch {
      payload.select();
      document.execCommand('copy');
      $('#copy-pix').textContent = 'Copiado!';
    }
    setTimeout(() => { $('#copy-pix').textContent = 'Copiar código Pix'; }, 2000);
  });

  $('#new-order').addEventListener('click', () => {
    $('#order-done').hidden = true;
    renderCart();
    document.querySelector('#cardapio').scrollIntoView({ behavior: 'smooth' });
  });
}

function showOrderDone({ order, pix }) {
  state.cart.clear();
  $('#cart-area').hidden = true;
  $('#cart-empty').hidden = true;
  $('#cart-bar').hidden = true;
  $('#nav-cart').textContent = 'Meu pedido';
  const itemsText = order.items.map((i) => `${i.quantity}× ${i.name}`).join(', ');
  $('#order-done-summary').textContent =
    `${itemsText} — total ${money(order.totalCents)} ` +
    `(${order.fulfillment === 'delivery' ? 'entrega' : 'retirada'}, ` +
    `${{ pix: 'Pix', cash: 'dinheiro', card: 'cartão' }[order.paymentMethod]}).`;
  if (pix) {
    $('#pix-area').hidden = false;
    $('#pix-qr').src = pix.qrDataUrl;
    $('#pix-payload').value = pix.payload;
  } else {
    $('#pix-area').hidden = true;
  }
  $('#order-done').hidden = false;
  $('#order-done').scrollIntoView({ behavior: 'smooth' });
}

// ---------------- navegação mobile ----------------

function bindNav() {
  const toggle = $('#nav-toggle');
  const menu = $('#menu-principal');
  toggle.addEventListener('click', () => {
    const open = menu.classList.toggle('is-open');
    toggle.setAttribute('aria-expanded', String(open));
  });
  $$('#menu-principal a').forEach((a) => a.addEventListener('click', () => {
    menu.classList.remove('is-open');
    toggle.setAttribute('aria-expanded', 'false');
  }));
}

bindNav();
bindCheckout();
loadShop().catch((err) => {
  $('#menu-empty').hidden = false;
  $('#menu-empty').textContent = `Não consegui carregar o cardápio: ${err.message}`;
});
