-- ════════════════════════════════════════════════════════════════
--  DESCUENTOS PROGRAMADOS POR PRODUCTO
--  Un producto puede tener un descuento (%) que solo rige entre dos
--  fechas (hora de Venezuela, ambas incluidas). Fuera de ese rango
--  el producto se vende a su precio normal, sin tocar nada.
--  precio_final_cop sigue siendo el precio normal; el precio con
--  descuento se calcula al mostrar y al cobrar.
--  En items_venta queda registrado el precio normal y el % aplicado.
--  Idempotente: se puede ejecutar varias veces.
-- ════════════════════════════════════════════════════════════════

BEGIN;

ALTER TABLE productos
  ADD COLUMN IF NOT EXISTS descuento_pct   NUMERIC(5,2),
  ADD COLUMN IF NOT EXISTS descuento_desde DATE,
  ADD COLUMN IF NOT EXISTS descuento_hasta DATE;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'productos_descuento_valido') THEN
    ALTER TABLE productos ADD CONSTRAINT productos_descuento_valido CHECK (
      (descuento_pct IS NULL AND descuento_desde IS NULL AND descuento_hasta IS NULL)
      OR (descuento_pct > 0 AND descuento_pct < 100 AND descuento_desde IS NOT NULL
          AND descuento_hasta IS NOT NULL AND descuento_desde <= descuento_hasta)
    );
  END IF;
END $$;

ALTER TABLE items_venta
  ADD COLUMN IF NOT EXISTS precio_normal_cop NUMERIC(14,2), -- precio del producto sin descuento (sin toppings)
  ADD COLUMN IF NOT EXISTS descuento_pct     NUMERIC(5,2);  -- % aplicado a ese producto en esa venta

COMMIT;
