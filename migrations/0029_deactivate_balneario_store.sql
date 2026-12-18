-- A loja MultiShow Balneário fechou (12/2026) e não faz mais pedidos.
-- Nada é apagado: a loja fica inativa, sai dos ciclos novos e o histórico dela continua
-- nos ciclos, conferências, perdas e faturamentos em que ela participou.
-- Um ciclo já aberto termina normalmente com ela, porque as lojas participantes ficam
-- gravadas em purchase_cycle_participating_stores.
UPDATE stores SET active = false WHERE slug = 'balneario' AND active = true;

-- Os logins da loja deixam de entrar e as sessões abertas são encerradas.
UPDATE sessions SET revoked_at = now()
WHERE revoked_at IS NULL
  AND user_id IN (
    SELECT u.id FROM users u JOIN stores s ON s.id = u.store_id WHERE s.slug = 'balneario'
  );

UPDATE users SET active = false, updated_at = now()
WHERE active = true
  AND store_id IN (SELECT id FROM stores WHERE slug = 'balneario');
