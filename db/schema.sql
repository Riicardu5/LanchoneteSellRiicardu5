-- ============================================================
-- Lanchonete (demonstrativo) — schema Neon Postgres
-- Idempotente: pode rodar de novo sem apagar dados.
-- Como usar: Neon Console -> seu projeto -> SQL Editor -> colar tudo -> Run.
-- IMPORTANTE: use o compute principal (read-write), NÃO uma réplica RO.
-- ============================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS shops (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug              text NOT NULL UNIQUE,
  name              text NOT NULL,
  address           text NOT NULL DEFAULT '',
  whatsapp          text NOT NULL DEFAULT '',
  instagram         text NOT NULL DEFAULT '',
  -- {"0": null, "1": ["10:00","23:00"], ...}  0=domingo ... 6=sábado
  opening_hours     jsonb NOT NULL DEFAULT '{"0":["16:00","23:00"],"1":["10:00","23:00"],"2":["10:00","23:00"],"3":["10:00","23:00"],"4":["10:00","23:00"],"5":["10:00","23:00"],"6":["10:00","23:00"]}'::jsonb,
  delivery_fee_cents integer NOT NULL DEFAULT 600 CHECK (delivery_fee_cents >= 0),
  min_order_cents    integer NOT NULL DEFAULT 1500 CHECK (min_order_cents >= 0),
  -- Pix: preparado, DESLIGADO no demonstrativo. O dono liga no painel
  -- depois da venda, com a chave dele. Sem confirmação automática:
  -- o pedido fica payment_status='pending' até o dono marcar como pago.
  pix_enabled       boolean NOT NULL DEFAULT false,
  pix_key           text NOT NULL DEFAULT '',
  pix_receiver_name text NOT NULL DEFAULT '',
  pix_city          text NOT NULL DEFAULT '',
  created_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS owners (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id       uuid NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  name          text NOT NULL DEFAULT '',
  email         text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sessions (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id   uuid NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sessions_owner_idx ON sessions(owner_id);

CREATE TABLE IF NOT EXISTS categories (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id    uuid NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  name       text NOT NULL,
  active     boolean NOT NULL DEFAULT true,
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS categories_shop_idx ON categories(shop_id, active, sort_order);

CREATE TABLE IF NOT EXISTS products (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id     uuid NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  category_id uuid REFERENCES categories(id) ON DELETE SET NULL,
  name        text NOT NULL,
  description text NOT NULL DEFAULT '',
  price_cents integer NOT NULL CHECK (price_cents >= 0),
  active      boolean NOT NULL DEFAULT true,
  sort_order  integer NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS products_shop_idx ON products(shop_id, active, sort_order);
CREATE INDEX IF NOT EXISTS products_category_idx ON products(category_id);

CREATE TABLE IF NOT EXISTS orders (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id            uuid NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  customer_name      text NOT NULL,
  customer_phone     text NOT NULL,
  fulfillment        text NOT NULL DEFAULT 'pickup'
                     CHECK (fulfillment IN ('pickup','delivery')),
  address            text NOT NULL DEFAULT '',
  notes              text NOT NULL DEFAULT '',
  status             text NOT NULL DEFAULT 'received'
                     CHECK (status IN ('received','preparing','ready','delivered','completed','cancelled')),
  payment_method     text NOT NULL DEFAULT 'cash'
                     CHECK (payment_method IN ('pix','cash','card')),
  payment_status     text NOT NULL DEFAULT 'pending'
                     CHECK (payment_status IN ('pending','paid')),
  -- valores gravados no ato, calculados no servidor a partir do banco
  subtotal_cents     integer NOT NULL CHECK (subtotal_cents >= 0),
  delivery_fee_cents integer NOT NULL DEFAULT 0 CHECK (delivery_fee_cents >= 0),
  total_cents        integer NOT NULL CHECK (total_cents >= 0),
  change_for_cents   integer CHECK (change_for_cents IS NULL OR change_for_cents >= 0),
  -- faturamento conta pela data da conclusão/entrega, não pela do pedido
  completed_at       timestamptz,
  ip_hash            text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS orders_shop_status_idx ON orders(shop_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_shop_created_idx ON orders(shop_id, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_phone_created_idx ON orders(customer_phone, created_at);
CREATE INDEX IF NOT EXISTS orders_completed_idx
  ON orders(shop_id, completed_at) WHERE status IN ('delivered','completed');

CREATE TABLE IF NOT EXISTS order_items (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id         uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  product_id       uuid REFERENCES products(id) ON DELETE SET NULL,
  -- nome/categoria/preço gravados no ato: mudar o cardápio depois
  -- não altera pedido antigo nem o faturamento
  name             text NOT NULL,
  category_name    text NOT NULL DEFAULT '',
  unit_price_cents integer NOT NULL CHECK (unit_price_cents >= 0),
  quantity         integer NOT NULL CHECK (quantity BETWEEN 1 AND 99),
  notes            text NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS order_items_order_idx ON order_items(order_id);

-- ============================================================
-- Seed do demonstrativo "Lanche do Zé" (só insere se não existir)
-- ============================================================
INSERT INTO shops (slug, name, address, whatsapp, instagram)
VALUES ('lanche-do-ze', 'Lanche do Zé',
        'Rua das Palmeiras, 456 — Centro, Balneário Camboriú/SC',
        '5547900000000', '@lanche.do.ze')
ON CONFLICT (slug) DO NOTHING;

INSERT INTO categories (shop_id, name, sort_order)
SELECT s.id, v.name, v.sort_order
FROM shops s
CROSS JOIN (VALUES
  ('Lanches', 1), ('Porções', 2), ('Bebidas', 3), ('Sobremesas', 4)
) AS v(name, sort_order)
WHERE s.slug = 'lanche-do-ze'
  AND NOT EXISTS (SELECT 1 FROM categories x WHERE x.shop_id = s.id);

INSERT INTO products (shop_id, category_id, name, description, price_cents, sort_order)
SELECT s.id, c.id, v.name, v.description, v.price_cents, v.sort_order
FROM shops s
CROSS JOIN (VALUES
  ('Lanches',    'X-Burger da Casa', 'Hambúrguer 150g, queijo, alface, tomate e molho especial no pão brioche.', 2490, 1),
  ('Lanches',    'X-Bacon Crocante', 'Hambúrguer 150g, bacon crocante, cheddar cremoso e cebola caramelizada.', 2990, 2),
  ('Lanches',    'X-Tudo do Zé',     'Dois hambúrgueres, bacon, ovo, queijo, presunto, alface e tomate. O mais pedido.', 3890, 3),
  ('Lanches',    'Frango Crocante',  'Filé de frango empanado, queijo, alface e maionese da casa.', 2690, 4),
  ('Lanches',    'Veggie Burger',    'Hambúrguer de grão-de-bico, queijo, alface, tomate e molho de ervas.', 2790, 5),
  ('Porções',    'Batata Frita',     'Porção generosa com páprica e sal grosso. Serve 2 pessoas.', 1990, 1),
  ('Porções',    'Batata com Cheddar e Bacon', 'Batata frita coberta com cheddar cremoso e bacon em cubos.', 2790, 2),
  ('Porções',    'Anéis de Cebola',  'Anéis de cebola empanados com molho barbecue.', 1890, 3),
  ('Bebidas',    'Refrigerante Lata', 'Coca, Guaraná ou Sprite — 350ml bem gelado.', 700, 1),
  ('Bebidas',    'Suco Natural',     'Laranja, maracujá ou abacaxi com hortelã — 500ml.', 1200, 2),
  ('Bebidas',    'Milkshake',        'Chocolate, morango ou Ovomaltine — 400ml com chantilly.', 1890, 3),
  ('Sobremesas', 'Brownie com Sorvete', 'Brownie quentinho com sorvete de creme e calda de chocolate.', 1690, 1),
  ('Sobremesas', 'Pudim da Casa',    'Pudim de leite condensado com calda de caramelo.', 990, 2)
) AS v(category_name, name, description, price_cents, sort_order)
JOIN categories c ON c.shop_id = s.id AND c.name = v.category_name
WHERE s.slug = 'lanche-do-ze'
  AND NOT EXISTS (SELECT 1 FROM products x WHERE x.shop_id = s.id);
