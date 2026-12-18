/* ============================================================
   Painel do dono (/admin) — login, pedidos, faturamento,
   cardápio e loja via /api. A página pública é o app.js.
   ============================================================ */
'use strict';

const SLUG = new URLSearchParams(location.search).get('loja') || 'lanche-do-ze';
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const state = {
  owner: null, shop: null, categories: [], products: [],
  revenuePeriod: 'month',
};

const money = (cents) => (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const toCents = (v) => Math.round(Number(String(v).replace(',', '.')) * 100);

// ---------------- foto do produto (upload ou URL) ----------------
// Foto enviada fica guardada (comprimida) no próprio banco, como data URL
// na coluna image_url. No campo de URL ela não aparece (é gigante): fica
// em dataset.uploadedImage do input, e o campo mostra só um aviso.
const MAX_IMAGE_SIDE = 1000;
const MAX_IMAGE_LENGTH = 600_000; // mesmo teto validado na API

const isUploadedImage = (value) => String(value || '').startsWith('data:image/');
const imageValueOf = (input) => input?.dataset.uploadedImage || input?.value.trim() || '';

function setImagePreview(img, value) {
  if (!img) return;
  img.hidden = !value;
  if (value) img.src = value;
  else img.removeAttribute('src');
}

function setImageField(input, img, value) {
  if (!input) return;
  if (isUploadedImage(value)) {
    input.dataset.uploadedImage = value;
    input.value = '';
    input.placeholder = 'Foto enviada (guardada no banco) — ou cole uma URL pra trocar';
  } else {
    delete input.dataset.uploadedImage;
    input.value = value || '';
    input.placeholder = '…ou cole a URL da foto (https://…)';
  }
  setImagePreview(img, value);
}

/** Redimensiona pra no máx. 1000px e comprime pra JPEG ~0.8 (fundo branco). */
async function compressImageFile(file) {
  if (!file.type.startsWith('image/')) throw new Error('Escolha um arquivo de imagem.');
  let bitmap = null;
  let objectUrl = null;
  try {
    if (window.createImageBitmap) {
      try {
        bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
      } catch {
        bitmap = await createImageBitmap(file);
      }
    } else {
      objectUrl = URL.createObjectURL(file);
      bitmap = await new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error('Não consegui ler essa imagem. Tente outra foto (JPG ou PNG).'));
        img.src = objectUrl;
      });
    }
    const width = bitmap.naturalWidth || bitmap.width;
    const height = bitmap.naturalHeight || bitmap.height;
    if (!width || !height) throw new Error('Não consegui ler essa imagem. Tente outra foto (JPG ou PNG).');

    let side = MAX_IMAGE_SIDE;
    let quality = 0.8;
    let dataUrl = '';
    for (let attempt = 0; attempt < 6; attempt++) {
      const scale = Math.min(1, side / Math.max(width, height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(width * scale));
      canvas.height = Math.max(1, Math.round(height * scale));
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#fff'; // PNG transparente vira fundo branco no JPEG
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      dataUrl = canvas.toDataURL('image/jpeg', quality);
      if (dataUrl.length <= MAX_IMAGE_LENGTH) return dataUrl;
      quality = Math.max(0.45, quality - 0.15);
      side = Math.round(side * 0.8);
    }
    throw new Error('Essa foto ficou grande demais mesmo comprimida. Tente uma imagem menor.');
  } finally {
    bitmap?.close?.();
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  }
}

async function handleImageFile(file, input, img, statusEl) {
  if (!file) return;
  if (statusEl) statusEl.textContent = 'Comprimindo a foto…';
  try {
    const dataUrl = await compressImageFile(file);
    setImageField(input, img, dataUrl);
    if (statusEl) statusEl.textContent = 'Foto pronta — clique em Salvar/Adicionar pra guardar.';
  } catch (err) {
    if (statusEl) statusEl.textContent = err.message;
    else alert(err.message);
  }
}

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

function todayStr() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());
}
function addDaysStr(dateStr, days) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}
function fmtDateTime(iso) {
  return new Date(iso).toLocaleString('pt-BR', {
    timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit',
    hour: '2-digit', minute: '2-digit',
  });
}

// ---------------- auth ----------------

async function refreshOwner() {
  try {
    const { owner } = await api('/api/auth/me');
    state.owner = owner;
  } catch {
    state.owner = null;
  }
  const logged = Boolean(state.owner);
  $('#owner-auth').hidden = logged;
  $('#owner-panel').hidden = !logged;
  if (logged) {
    $('#owner-who').textContent = `Logado como ${state.owner.name || state.owner.email}`;
    await loadCatalog();
    await loadOrders();
  } else {
    const { needsSetup } = await api(`/api/auth/setup-status?slug=${encodeURIComponent(SLUG)}`)
      .catch(() => ({ needsSetup: false }));
    $('#owner-login-form').hidden = needsSetup;
    $('#owner-setup-form').hidden = !needsSetup;
  }
}

function bindAuth() {
  $('#owner-login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('#login-error');
    err.hidden = true;
    try {
      await api('/api/auth/login', {
        method: 'POST',
        body: { email: $('#login-email').value, password: $('#login-password').value },
      });
      await refreshOwner();
    } catch (error) {
      err.textContent = error.message;
      err.hidden = false;
    }
  });

  $('#owner-setup-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('#setup-error');
    err.hidden = true;
    try {
      await api('/api/auth/setup', {
        method: 'POST',
        body: {
          slug: SLUG,
          name: $('#setup-name').value,
          email: $('#setup-email').value,
          password: $('#setup-password').value,
          setupToken: $('#setup-token').value,
        },
      });
      await refreshOwner();
    } catch (error) {
      err.textContent = error.message;
      err.hidden = false;
    }
  });

  $('#owner-logout').addEventListener('click', async () => {
    await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
    await refreshOwner();
  });
}

// ---------------- pedidos ----------------

const STATUS_LABEL = {
  received: 'Recebido', preparing: 'Preparando', ready: 'Pronto',
  delivered: 'Entregue', completed: 'Concluído', cancelled: 'Cancelado',
};
const NEXT_STATUS = {
  received: 'preparing', preparing: 'ready', ready: 'completed',
};
const PAYMENT_LABEL = { pix: 'Pix', cash: 'Dinheiro', card: 'Cartão' };

async function loadOrders() {
  const filter = $('#orders-filter').value;
  const { orders } = await api(`/api/owner/orders?filter=${filter}`);
  const active = orders.filter((o) => !['completed', 'cancelled'].includes(o.status)).length;
  $('#orders-stats').innerHTML =
    `<span class="stat-chip"><strong>${orders.length}</strong> pedido(s)</span>` +
    `<span class="stat-chip"><strong>${active}</strong> em andamento</span>`;
  $('#orders-empty').hidden = orders.length > 0;
  $('#orders-list').innerHTML = orders.map(orderCard).join('');
  bindOrderActions();
}

function orderCard(o) {
  const items = o.items.map((i) =>
    `<li>${i.quantity}× ${esc(i.name)}${i.notes ? ` <em>(${esc(i.notes)})</em>` : ''} — ${money(i.unitPriceCents * i.quantity)}</li>`).join('');
  const next = NEXT_STATUS[o.status];
  const phoneDisplay = o.customerPhone.replace(/^55/, '');
  return `<article class="owner-card order-card status-${o.status}">
    <div class="order-head">
      <strong>${esc(o.customerName)}</strong>
      <span class="status-badge">${STATUS_LABEL[o.status]}</span>
      <span class="duration">${fmtDateTime(o.createdAt)}</span>
    </div>
    <p class="panel-hint">
      ${o.fulfillment === 'delivery' ? `🛵 Entrega: ${esc(o.address)}` : '🏃 Retirada no balcão'}
      · <a href="https://wa.me/${o.customerPhone}" target="_blank" rel="noopener">WhatsApp ${esc(phoneDisplay)}</a>
    </p>
    <ul class="order-items">${items}</ul>
    ${o.notes ? `<p class="panel-hint">Obs.: ${esc(o.notes)}</p>` : ''}
    <div class="hero-card-row"><span>Subtotal</span><strong>${money(o.subtotalCents)}</strong></div>
    ${o.deliveryFeeCents ? `<div class="hero-card-row"><span>Taxa de entrega</span><strong>${money(o.deliveryFeeCents)}</strong></div>` : ''}
    <div class="hero-card-row cart-grand-total"><span>Total</span><strong>${money(o.totalCents)}</strong></div>
    <p class="panel-hint">
      Pagamento: <strong>${PAYMENT_LABEL[o.paymentMethod]}</strong> ·
      ${o.paymentStatus === 'paid' ? '✅ Pago' : '⏳ Pendente'}
      ${o.changeForCents ? `· troco pra ${money(o.changeForCents)}` : ''}
    </p>
    <div class="order-actions">
      ${next ? `<button class="btn btn-small" type="button" data-order-next="${o.id}" data-next="${next}">Marcar ${STATUS_LABEL[next].toLowerCase()}</button>` : ''}
      ${o.status === 'ready' && o.fulfillment === 'delivery'
        ? `<button class="btn btn-small" type="button" data-order-next="${o.id}" data-next="delivered">Marcar entregue</button>` : ''}
      <button class="btn btn-ghost btn-small" type="button" data-order-pay="${o.id}" data-pay="${o.paymentStatus === 'paid' ? 'pending' : 'paid'}">
        ${o.paymentStatus === 'paid' ? 'Desmarcar pago' : 'Marcar como pago'}
      </button>
      <select data-order-status="${o.id}" aria-label="Mudar status do pedido">
        ${Object.entries(STATUS_LABEL).map(([v, label]) =>
          `<option value="${v}" ${v === o.status ? 'selected' : ''}>${label}</option>`).join('')}
      </select>
    </div>
  </article>`;
}

function bindOrderActions() {
  const patch = async (path, body) => {
    try {
      await api(path, { method: 'PATCH', body });
      await loadOrders();
    } catch (err) {
      alert(err.message);
    }
  };
  $$('[data-order-next]').forEach((b) => b.addEventListener('click', () =>
    patch(`/api/owner/orders/${b.dataset.orderNext}`, { status: b.dataset.next })));
  $$('[data-order-pay]').forEach((b) => b.addEventListener('click', () =>
    patch(`/api/owner/orders/${b.dataset.orderPay}/payment`, { paymentStatus: b.dataset.pay })));
  $$('[data-order-status]').forEach((sel) => sel.addEventListener('change', () =>
    patch(`/api/owner/orders/${sel.dataset.orderStatus}`, { status: sel.value })));
}

// ---------------- faturamento ----------------

async function loadRevenue() {
  const date = $('#revenue-date').value || todayStr();
  const data = await api(`/api/owner/revenue?period=${state.revenuePeriod}&date=${date}`);
  $('#revenue-stats').innerHTML = `
    <span class="stat-chip">Total <strong>${money(data.total_cents)}</strong></span>
    <span class="stat-chip"><strong>${data.count}</strong> pedido(s)</span>
    <span class="stat-chip">Ticket médio <strong>${money(data.average_ticket_cents)}</strong></span>
    <span class="stat-chip">${data.range.start} a ${addDaysStr(data.range.end, -1)}</span>`;
  const list = (rows) => rows.length
    ? rows.map((r) => `<li><span>${esc(r.name)} (${r.count})</span><strong>${money(r.total_cents)}</strong></li>`).join('')
    : '<li><span>Nada concluído no período.</span></li>';
  $('#revenue-by-product').innerHTML = list(data.by_product);
  $('#revenue-by-category').innerHTML = list(data.by_category);
}

// ---------------- cardápio + loja ----------------

async function loadCatalog() {
  const data = await api('/api/owner/catalog');
  state.shop = data.shop;
  state.categories = data.categories;
  state.products = data.products;
  $$('[data-shop-name]').forEach((el) => { el.textContent = data.shop.name; });
  document.title = `Painel do dono — ${data.shop.name}`;
  renderCatalog();
  fillShopForm();
}

function renderCatalog() {
  $('#owner-categories').innerHTML = state.categories.map((c) => `
    <div class="catalog-row ${c.active ? '' : 'is-inactive'}">
      <input type="text" value="${esc(c.name)}" data-cat-name="${c.id}" aria-label="Nome da categoria" />
      <label class="check-label"><input type="checkbox" data-cat-active="${c.id}" ${c.active ? 'checked' : ''} /> ativa</label>
      <button class="btn btn-small" type="button" data-cat-save="${c.id}">Salvar</button>
      <button class="btn btn-ghost btn-small" type="button" data-cat-delete="${c.id}">Desativar</button>
    </div>`).join('') || '<p class="empty-note">Nenhuma categoria ainda.</p>';

  const catOptions = (selected) => `<option value="">Sem categoria</option>` + state.categories
    .map((c) => `<option value="${c.id}" ${c.id === selected ? 'selected' : ''}>${esc(c.name)}</option>`).join('');
  $('#product-category').innerHTML = catOptions('');

  $('#owner-products').innerHTML = state.products.map((p) => `
    <div class="catalog-row catalog-row-product ${p.active ? '' : 'is-inactive'}">
      <input type="text" value="${esc(p.name)}" data-prod-name="${p.id}" aria-label="Nome do produto" />
      <select data-prod-category="${p.id}" aria-label="Categoria">${catOptions(p.categoryId)}</select>
      <input type="number" min="0" step="0.01" value="${(p.priceCents / 100).toFixed(2)}" data-prod-price="${p.id}" aria-label="Preço em reais" />
      <input type="text" value="${esc(p.description)}" data-prod-description="${p.id}" aria-label="Descrição" placeholder="Descrição" />
      <span class="prod-image-field">
        ${p.imageUrl ? `<img class="product-thumb" src="${esc(p.imageUrl)}" alt="" loading="lazy" data-prod-thumb="${p.id}" onerror="this.hidden=true" />` : `<img class="product-thumb" alt="" data-prod-thumb="${p.id}" hidden />`}
        <span class="prod-image-controls">
          <input type="url" value="${isUploadedImage(p.imageUrl) ? '' : esc(p.imageUrl || '')}"
            ${isUploadedImage(p.imageUrl) ? `data-uploaded-image="${esc(p.imageUrl)}"` : ''}
            data-prod-image="${p.id}" aria-label="Foto do produto"
            placeholder="${isUploadedImage(p.imageUrl) ? 'Foto enviada (guardada no banco) — ou cole uma URL pra trocar' : '…ou cole a URL da foto (https://…)'}" />
          <span class="prod-image-actions">
            <label class="btn btn-ghost btn-small prod-upload-btn" for="prod-image-file-${p.id}">Enviar foto</label>
            <input id="prod-image-file-${p.id}" type="file" accept="image/*" hidden data-prod-image-file="${p.id}" />
            <button class="btn btn-ghost btn-small" type="button" data-prod-image-remove="${p.id}">Remover foto</button>
          </span>
        </span>
      </span>
      <label class="check-label"><input type="checkbox" data-prod-active="${p.id}" ${p.active ? 'checked' : ''} /> ativo</label>
      <button class="btn btn-small" type="button" data-prod-save="${p.id}">Salvar</button>
      <button class="btn btn-ghost btn-small" type="button" data-prod-delete="${p.id}">Desativar</button>
    </div>`).join('') || '<p class="empty-note">Nenhum produto ainda.</p>';

  const act = async (fn) => { try { await fn(); await loadCatalog(); } catch (err) { alert(err.message); } };
  $$('[data-cat-save]').forEach((b) => b.addEventListener('click', () => act(() =>
    api(`/api/owner/categories/${b.dataset.catSave}`, {
      method: 'PUT',
      body: {
        name: $(`[data-cat-name="${b.dataset.catSave}"]`).value,
        active: $(`[data-cat-active="${b.dataset.catSave}"]`).checked,
      },
    }))));
  $$('[data-cat-delete]').forEach((b) => b.addEventListener('click', () => act(() =>
    api(`/api/owner/categories/${b.dataset.catDelete}`, { method: 'DELETE' }))));
  $$('[data-prod-save]').forEach((b) => b.addEventListener('click', () => act(() =>
    api(`/api/owner/products/${b.dataset.prodSave}`, {
      method: 'PUT',
      body: {
        name: $(`[data-prod-name="${b.dataset.prodSave}"]`).value,
        categoryId: $(`[data-prod-category="${b.dataset.prodSave}"]`).value || null,
        priceCents: toCents($(`[data-prod-price="${b.dataset.prodSave}"]`).value),
        description: $(`[data-prod-description="${b.dataset.prodSave}"]`).value,
        imageUrl: imageValueOf($(`[data-prod-image="${b.dataset.prodSave}"]`)),
        active: $(`[data-prod-active="${b.dataset.prodSave}"]`).checked,
      },
    }))));
  $$('[data-prod-delete]').forEach((b) => b.addEventListener('click', () => act(() =>
    api(`/api/owner/products/${b.dataset.prodDelete}`, { method: 'DELETE' }))));
}

function fillShopForm() {
  const shop = state.shop;
  $('#shop-name').value = shop.name;
  $('#shop-address').value = shop.address;
  $('#shop-whatsapp-input').value = shop.whatsapp;
  $('#shop-instagram-input').value = shop.instagram;
  $('#shop-delivery-fee').value = (shop.deliveryFeeCents / 100).toFixed(2);
  $('#shop-min-order').value = (shop.minOrderCents / 100).toFixed(2);
  $('#shop-pix-enabled').value = String(shop.pixEnabled);
  $('#shop-pix-key').value = shop.pixKey;
  $('#shop-pix-name').value = shop.pixReceiverName;
  $('#shop-pix-city').value = shop.pixCity;
  const days = ['Domingo', 'Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado'];
  $('#shop-hours-editor').innerHTML = days.map((label, d) => {
    const h = shop.openingHours[String(d)];
    return `<div class="form-grid hours-row">
      <span class="hours-day">${label}</span>
      <div class="field"><label for="hours-open-${d}">Abre</label>
        <input id="hours-open-${d}" type="time" value="${h ? h[0] : ''}" /></div>
      <div class="field"><label for="hours-close-${d}">Fecha</label>
        <input id="hours-close-${d}" type="time" value="${h ? h[1] : ''}" /></div>
    </div>`;
  }).join('');
}

// ---------------- bindings ----------------

function bindPanel() {
  $$('[data-owner-tab]').forEach((btn) => btn.addEventListener('click', () => {
    $$('[data-owner-tab]').forEach((b) => b.classList.toggle('btn-ghost', b !== btn));
    $$('[data-owner-pane]').forEach((pane) => { pane.hidden = pane.dataset.ownerPane !== btn.dataset.ownerTab; });
    if (btn.dataset.ownerTab === 'pedidos') loadOrders();
    if (btn.dataset.ownerTab === 'faturamento') loadRevenue();
    if (btn.dataset.ownerTab === 'cardapio' || btn.dataset.ownerTab === 'loja') loadCatalog();
  }));

  $$('[data-revenue-period]').forEach((btn) => btn.addEventListener('click', () => {
    state.revenuePeriod = btn.dataset.revenuePeriod;
    $$('[data-revenue-period]').forEach((b) => b.classList.toggle('btn-ghost', b !== btn));
    loadRevenue();
  }));
  $('#revenue-date').value = todayStr();
  $('#revenue-date').addEventListener('change', loadRevenue);
  $('#orders-filter').addEventListener('change', loadOrders);
  $('#orders-refresh').addEventListener('click', loadOrders);

  $('#category-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/owner/categories', { method: 'POST', body: { name: $('#category-name').value } });
      $('#category-name').value = '';
      await loadCatalog();
    } catch (err) { alert(err.message); }
  });

  $('#product-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/owner/products', {
        method: 'POST',
        body: {
          name: $('#product-name').value,
          categoryId: $('#product-category').value || null,
          priceCents: toCents($('#product-price').value),
          description: $('#product-description').value,
          imageUrl: imageValueOf($('#product-image')),
        },
      });
      e.target.reset();
      setImageField($('#product-image'), $('#product-image-preview'), '');
      $('#product-image-status').textContent =
        'Do celular ou computador: a foto é comprimida e guardada no banco da loja.';
      await loadCatalog();
    } catch (err) { alert(err.message); }
  });

  // Digitar uma URL troca a foto enviada; limpar o campo sem foto enviada
  // apaga a prévia. A foto enviada só sai no "Remover foto" ou colando URL.
  const onImageUrlInput = (input, img) => {
    const url = input.value.trim();
    if (url) delete input.dataset.uploadedImage;
    setImagePreview(img, url || input.dataset.uploadedImage || '');
  };
  $('#product-image').addEventListener('input', (e) =>
    onImageUrlInput(e.target, $('#product-image-preview')));
  $('#product-image-file').addEventListener('change', async (e) => {
    await handleImageFile(e.target.files?.[0], $('#product-image'),
      $('#product-image-preview'), $('#product-image-status'));
    e.target.value = ''; // permite escolher o mesmo arquivo de novo
  });
  $('#product-image-remove').addEventListener('click', () => {
    setImageField($('#product-image'), $('#product-image-preview'), '');
    $('#product-image-status').textContent =
      'Foto removida — sem foto, o cardápio mostra o desenho padrão.';
  });

  document.addEventListener('input', (e) => {
    if (e.target.matches?.('[data-prod-image]')) {
      onImageUrlInput(e.target, $(`[data-prod-thumb="${e.target.dataset.prodImage}"]`));
    }
  });
  document.addEventListener('change', async (e) => {
    if (e.target.matches?.('[data-prod-image-file]')) {
      const id = e.target.dataset.prodImageFile;
      await handleImageFile(e.target.files?.[0],
        $(`[data-prod-image="${id}"]`), $(`[data-prod-thumb="${id}"]`), null);
      e.target.value = '';
    }
  });
  document.addEventListener('click', (e) => {
    const btn = e.target.closest?.('[data-prod-image-remove]');
    if (btn) {
      const id = btn.dataset.prodImageRemove;
      setImageField($(`[data-prod-image="${id}"]`), $(`[data-prod-thumb="${id}"]`), '');
    }
  });

  $('#shop-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('#shop-error');
    err.hidden = true;
    $('#shop-saved').hidden = true;
    const openingHours = {};
    for (let d = 0; d <= 6; d++) {
      const open = $(`#hours-open-${d}`).value;
      const close = $(`#hours-close-${d}`).value;
      openingHours[String(d)] = open && close ? [open, close] : null;
    }
    try {
      await api('/api/owner/shop', {
        method: 'PUT',
        body: {
          name: $('#shop-name').value,
          address: $('#shop-address').value,
          whatsapp: $('#shop-whatsapp-input').value,
          instagram: $('#shop-instagram-input').value,
          openingHours,
          deliveryFeeCents: toCents($('#shop-delivery-fee').value || 0),
          minOrderCents: toCents($('#shop-min-order').value || 0),
          pixEnabled: $('#shop-pix-enabled').value === 'true',
          pixKey: $('#shop-pix-key').value,
          pixReceiverName: $('#shop-pix-name').value,
          pixCity: $('#shop-pix-city').value,
        },
      });
      $('#shop-saved').hidden = false;
      await loadCatalog();
    } catch (error) {
      err.textContent = error.message;
      err.hidden = false;
    }
  });
}

bindAuth();
bindPanel();
refreshOwner().catch(() => {});
