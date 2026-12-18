-- Migration 0030: Peso da caixa confirmado no Lançamento de Custos (v1.6)
--
-- Produtos como goiaba, maçã argentina e algumas bananas chegam em caixas com
-- peso diferente do padrão. A Precificação divide o custo da caixa pela
-- conversão do produto; com o peso errado, o preço sai errado.
--   1. products.variable_box_weight — "peso variável": o comprador confirma o
--      peso da caixa a cada compra antes de marcar o produto como comprado.
--   2. purchase_cycle_product_costs.box_weight_kg — peso da caixa desta compra
--      (ciclo × produto). A Precificação usa esse peso no lugar da conversão do
--      produto, e a Destinação o sugere para todos os fornecedores do ciclo.
-- Aditiva: não altera custos nem conversões existentes.

BEGIN;

ALTER TABLE products
  ADD COLUMN IF NOT EXISTS variable_box_weight boolean NOT NULL DEFAULT false;

ALTER TABLE purchase_cycle_product_costs
  ADD COLUMN IF NOT EXISTS box_weight_kg numeric(12, 3);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'purchase_cycle_product_costs_box_weight_check') THEN
    ALTER TABLE purchase_cycle_product_costs
      ADD CONSTRAINT purchase_cycle_product_costs_box_weight_check
      CHECK (box_weight_kg IS NULL OR (box_weight_kg > 0 AND box_weight_kg <= 9999));
  END IF;
END $$;

-- Marcação inicial dos produtos citados (comprados em caixa e vendidos em kg).
-- As bananas variam caso a caso e são marcadas no cadastro do produto.
UPDATE products p
SET variable_box_weight = true
FROM product_pricing_parameters pp
WHERE pp.product_id = p.id
  AND p.variable_box_weight = false
  AND upper(p.purchase_format) <> 'KG'
  AND upper(pp.sale_unit) = 'KG'
  AND (upper(p.name) LIKE 'GOIABA%' OR upper(p.name) LIKE 'MACA ARGENTINA%');

COMMIT;
