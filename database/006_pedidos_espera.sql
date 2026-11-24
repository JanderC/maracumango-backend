-- ════════════════════════════════════════════════════════════════
--  PEDIDOS EN ESPERA
--  Un pedido armado en Ventas que todavía no se cobra (el cliente
--  se fue y vuelve después). NO es una venta: no toca caja,
--  inventario ni reportes. Al cobrarlo se registra como venta normal
--  y se borra de aquí.
--  Idempotente: se puede ejecutar varias veces.
-- ════════════════════════════════════════════════════════════════

BEGIN;

CREATE TABLE IF NOT EXISTS pedidos_espera (
  id          SERIAL PRIMARY KEY,
  referencia  VARCHAR(80) NOT NULL,          -- nombre o seña del cliente (ej: "Señora camisa roja")
  items       JSONB NOT NULL,                -- carrito tal como estaba (productos, cantidades, toppings)
  notas       TEXT,
  total_cop   NUMERIC(14,2) NOT NULL DEFAULT 0, -- total estimado al momento de guardarlo
  creado_por  INTEGER REFERENCES usuarios(id),
  creado_en   TIMESTAMP NOT NULL DEFAULT NOW()
);

COMMIT;
