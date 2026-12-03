import { readdir, readFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ProductPhoto } from "../../src/components/product-photo";
import { discoverMigrations } from "../../scripts/migration-runner.mjs";

describe("arquitetura e isolamento de módulos", () => {
  it("impede vazamento de banco nos módulos de regras", async () => {
    const modulesDir = path.resolve("src", "modules");
    const moduleFiles = (await readdir(modulesDir, { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
      .map((entry) => path.join(entry.parentPath, entry.name));

    for (const file of moduleFiles) {
      const source = await readFile(file, "utf8");
      const moduleName = path.relative(modulesDir, file).split(path.sep)[0];
      const imports = [...source.matchAll(/from ["']@\/modules\/([^/"']+)/g)].map((match) => match[1]);
      if (path.basename(file) === "repository.ts") expect(imports.filter((name) => name !== moduleName && name !== "identity")).toEqual([]);
    }
  });

  it("descobre e ordena as migrations, incluindo a 0028 de rascunhos", async () => {
    const migrations = await discoverMigrations(path.resolve("migrations"));
    const versions = migrations.map((filename) => filename.slice(0, 4));
    expect(versions.slice(0, 26)).toEqual(
      Array.from({ length: 26 }, (_, index) => String(index + 1).padStart(4, "0")),
    );
    expect(versions).toContain("0028");
    expect(versions).toEqual([...versions].sort());
  });

  it("mantém a 0023 aditiva: nome fantasia preenchido e registro de ciclos encerrados", async () => {
    const migration = await readFile("migrations/0023_supplier_trade_name_and_cycle_archives.sql", "utf8");
    expect(migration).toContain("CREATE TABLE IF NOT EXISTS purchase_cycle_archives");
    expect(migration).toContain("left(btrim(corporate_name), 15)");
    expect(migration).toContain("WHERE trade_name IS NULL OR btrim(trade_name) = ''");
    expect(migration).not.toMatch(/DROP COLUMN|DROP TABLE|DELETE FROM/i);
    const updates = migration.match(/^UPDATE\s+(\w+)/gim) ?? [];
    expect(updates.map((u) => u.split(/\s+/)[1].toLowerCase())).toEqual(["suppliers"]);
  });

  it("mantém a 0022 aditiva: permissão de exclusão de perdas e itens fora do pedido", async () => {
    const migration = await readFile("migrations/0022_losses_manager_cancel_and_conference_outside_items.sql", "utf8");
    expect(migration).toContain("'perdas:excluir'");
    expect(migration).toContain("ADD COLUMN IF NOT EXISTS added_outside_order");
    expect(migration).toContain("WHERE role = 'GESTOR'");
    expect(migration).not.toMatch(/CREATE TABLE|DROP COLUMN|DROP TABLE|DELETE FROM/i);
    const updates = migration.match(/^UPDATE\s+(\w+)/gim) ?? [];
    expect(updates.map((u) => u.split(/\s+/)[1].toLowerCase())).toEqual(["users"]);
  });

  it("mantém a 0021 restrita à permissão do Fechamento integrado", async () => {
    const migration = await readFile("migrations/0021_phase6_reconciliation_permission.sql", "utf8");
    expect(migration).toContain("'fechamento:consultar'");
    expect(migration).toContain("WHERE role = 'GESTOR'");
    expect(migration).not.toMatch(/CREATE TABLE|DROP COLUMN|DROP TABLE|DELETE FROM/i);
    const updates = migration.match(/^UPDATE\s+(\w+)/gim) ?? [];
    expect(updates.map((u) => u.split(/\s+/)[1].toLowerCase())).toEqual(["users"]);
  });

  it("mantém o repository do Fechamento integrado somente leitura", async () => {
    const source = await readFile("src/modules/purchasing/reconciliation/repository.ts", "utf8");
    expect(source).not.toMatch(/\b(INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM)\b/i);
  });

  it("notas no Fechamento: ações exigem a permissão do Fechamento e a 0024 não altera notas nem usuários", async () => {
    const actions = await readFile("src/modules/purchasing/reconciliation/closing-actions.ts", "utf8");
    expect(actions.match(/hasPermission\(principal, "fechamento:consultar"\)/g)).toHaveLength(1);
    expect(actions.match(/await authorize\(\)/g)).toHaveLength(3);
    const migration = await readFile("migrations/0024_invoice_entries.sql", "utf8");
    expect(migration).toContain("CREATE TABLE IF NOT EXISTS purchase_cycle_invoice_entries");
    expect(migration).not.toMatch(/\b(ALTER\s+TABLE|UPDATE|DELETE\s+FROM)\b/i);
  });

  it("mantém a 0020 aditiva com cancelamento auditado de conferência sem pedido substituto", async () => {
    const migration = await readFile("migrations/0020_store_delivery_conference_cancellation.sql", "utf8");
    expect(migration).toContain("ADD COLUMN IF NOT EXISTS cancelled_at");
    expect(migration).toContain("ADD COLUMN IF NOT EXISTS cancelled_by");
    expect(migration).toContain("ADD COLUMN IF NOT EXISTS cancellation_reason");
    expect(migration).toContain("'IN_PROGRESS', 'FINALIZED', 'CANCELLED'");
    expect(migration).not.toMatch(/DROP COLUMN|DROP TABLE|DELETE FROM/i);
  });

  it("mantém a 0019 aditiva com reconciliação de conferência e revisão vigente do pedido", async () => {
    const migration = await readFile("migrations/0019_store_delivery_conference_reconciliation.sql", "utf8");
    expect(migration).toContain("ADD COLUMN IF NOT EXISTS removed_from_order");
    expect(migration).toContain("ADD COLUMN IF NOT EXISTS reconciled_at");
    expect(migration).toContain("ADD COLUMN IF NOT EXISTS reconciled_by");
    expect(migration).not.toMatch(/DROP COLUMN|DROP TABLE|DELETE FROM/i);
  });

  it("mantém a 0018 aditiva com conferência física e lançamento de perdas", async () => {
    const migration = await readFile("migrations/0018_store_delivery_conferences_and_losses.sql", "utf8");
    expect(migration).toContain("CREATE TABLE IF NOT EXISTS store_delivery_conferences");
    expect(migration).toContain("CREATE TABLE IF NOT EXISTS store_delivery_conference_items");
    expect(migration).toContain("CREATE TABLE IF NOT EXISTS store_loss_records");
    expect(migration).toContain("store_delivery_conferences_cycle_store_unique");
  });

  it("mantém a 0017 aditiva com registro e vinculação de notas fiscais às destinações", async () => {
    const migration = await readFile("migrations/0017_purchase_cycle_invoices.sql", "utf8");
    expect(migration).toContain("CREATE TABLE IF NOT EXISTS purchase_cycle_invoices");
    expect(migration).toContain("CREATE TABLE IF NOT EXISTS purchase_cycle_invoice_items");
    expect(migration).toContain("purchase_cycle_invoices_unique");
  });

  it("mantém a 0016 aditiva com decisões de fornecedor, revisões e fechamento por loja", async () => {
    const migration = await readFile("migrations/0016_store_first_allocations_and_closures.sql", "utf8");
    expect(migration).toContain("CREATE TABLE IF NOT EXISTS purchase_cycle_product_supplier_decisions");
    expect(migration).toContain("CREATE TABLE IF NOT EXISTS purchase_cycle_supplier_store_reviews");
    expect(migration).toContain("CREATE TABLE IF NOT EXISTS purchase_cycle_store_closures");
    expect(migration).toContain("decisions_cycle_supp_prod_store_unique");
  });

  it("mantém a 0015 aditiva com alocações e fechamento do comprador", async () => {
    const migration = await readFile("migrations/0015_purchase_allocations.sql", "utf8");
    expect(migration).toContain("CREATE TABLE IF NOT EXISTS purchase_cycle_product_allocations");
    expect(migration).toContain("CREATE TABLE IF NOT EXISTS purchase_cycle_buyer_closures");
    expect(migration).toContain("allocations_cycle_supp_prod_store_unique");
    expect(migration).toContain("compras:destinacao");
  });

  it("mantém a 0014 aditiva com vinculação de fornecedores a produtos e regras de exclusividade", async () => {
    const migration = await readFile("migrations/0014_product_suppliers.sql", "utf8");
    expect(migration).toContain("CREATE TABLE IF NOT EXISTS product_suppliers");
    expect(migration).toContain("product_suppliers_unique");
    expect(migration).toContain("product_suppliers_single_primary_idx");
    expect(migration).toContain("product_suppliers_single_exclusive_idx");
    expect(migration).toContain("product_suppliers_exclusive_implies_primary");
  });

  it("mantém a 0013 aditiva com cadastro de fornecedores e regras documentais", async () => {
    const migration = await readFile("migrations/0013_suppliers.sql", "utf8");
    expect(migration).toContain("CREATE TABLE IF NOT EXISTS suppliers");
    expect(migration).toContain("suppliers_tax_id_unique");
    expect(migration).toContain("compras:fornecedores");
    expect(migration).toContain("gestor:fornecedores");
  });

  it("mantém a 0012 aditiva com backfill e constraints de permissões", async () => {
    const migration = await readFile("migrations/0012_user_permissions_and_management.sql", "utf8");
    expect(migration).toContain("ADD COLUMN IF NOT EXISTS permissions text[] NOT NULL DEFAULT '{}'");
    expect(migration).toContain("users_permissions_valid_check");
    expect(migration).toContain("users_store_permission_check");
  });

  it("mantém a 0011 aditiva e prepara fotos sem implementar armazenamento", async () => {
    const migration = await readFile("migrations/0011_product_catalog_management.sql", "utf8");
    expect(migration).toContain("ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1");
    expect(migration).toContain("ADD COLUMN IF NOT EXISTS photo_key text");
    expect(migration).toContain("ADD COLUMN IF NOT EXISTS photo_updated_at timestamptz");
    expect(migration).not.toMatch(/UPDATE\s+products\b/i);
  });

  it("rejeita prefixos numéricos duplicados", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "migration-prefixes-"));
    try {
      await writeFile(path.join(directory, "0009_one.sql"), "SELECT 1;");
      await writeFile(path.join(directory, "9_two.sql"), "SELECT 2;");
      await expect(discoverMigrations(directory)).rejects.toThrow(/prefixo numérico duplicado/i);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("empacota todas as migrations versionadas na imagem runtime", async () => {
    const dockerfile = await readFile("Dockerfile", "utf8");
    expect(dockerfile).toContain("/app/migrations ./migrations");
    expect(dockerfile).not.toMatch(/\/app\/migrations\/\d{4}_.+\.sql/);
  });

  it("usa um único runner em desenvolvimento e produção sem listas hardcoded", async () => {
    const [development, production, dockerfile] = await Promise.all([
      readFile("scripts/migrate.ts", "utf8"),
      readFile("scripts/entrypoint.mjs", "utf8"),
      readFile("Dockerfile", "utf8"),
    ]);

    expect(development).toContain('from "./migration-runner.mjs"');
    expect(production).toContain('from "./migration-runner.mjs"');
    expect(`${development}\n${production}`).not.toMatch(/\d+_[^"']+\.sql/);
    expect(production).toContain("process.env.DATABASE_URL_FILE");
    expect(production.indexOf("await runMigrations")).toBeLessThan(production.indexOf("spawn("));
    expect(dockerfile).toContain("/app/migrations ./migrations");
    expect(dockerfile).toContain("/app/scripts/migration-runner.mjs ./migration-runner.mjs");
    expect(dockerfile).not.toMatch(/migrations\/\d+_[^\s]+\.sql/);
  });

  it("mantém a 0010 aditiva e compatível com revisões históricas", async () => {
    const migration = await readFile("migrations/0010_pricing_review_decisions.sql", "utf8");
    expect(migration).toContain("ADD COLUMN IF NOT EXISTS decided_price numeric(18,2)");
    expect(migration).toContain("ADD COLUMN IF NOT EXISTS decision_origin text");
    expect(migration).toContain("decided_price IS NULL AND decision_origin IS NULL");
    expect(migration).not.toMatch(/UPDATE\s+pricing_reviews\b/i);
  });

  it("mantém a 0008 aditiva, sem recalcular histórico e com ownership explícito", async () => {
    const migration = await readFile("migrations/0008_purchase_calendar_settings.sql", "utf8");
    expect(migration).toContain("CREATE TABLE IF NOT EXISTS purchase_calendar_settings");
    expect(migration).toContain("ALTER TABLE public.purchase_calendar_settings OWNER TO");
    expect(migration).not.toMatch(/UPDATE\s+(?:orders|purchase_cycle_product_costs|pricing_reviews)\b/i);
  });

  it("mantém a 0009 aditiva e não inventa preço aplicado no histórico", async () => {
    const migration = await readFile("migrations/0009_pricing_review_applied_price.sql", "utf8");
    expect(migration).toContain("ADD COLUMN IF NOT EXISTS applied_price numeric(18,2)");
    expect(migration).toContain("applied_price IS NULL OR applied_price > 0");
    expect(migration).not.toMatch(/UPDATE\s+pricing_reviews\b/i);
    expect(migration).not.toMatch(/DEFAULT\s+/i);
  });

  it("preserva a seleção oficial e usa a referência efetivamente comprada", async () => {
    const repository = await readFile("src/modules/pricing/analysis/repository.ts", "utf8");
    const service = await readFile("src/modules/pricing/analysis/service.ts", "utf8");
    const detail = await readFile("src/modules/pricing/analysis/pricing-detail.tsx", "utf8");
    expect(repository).toContain("c.purchased AND c.cost IS NOT NULL");
    expect(repository).toContain("max(c.purchase_cycle_date) AS cycle_date");
    expect(repository).toContain("c.purchase_cycle_date <= ${operationalDate}::date");
    expect(repository).toContain("c.purchase_cycle_date <= pricing_reference.cycle_date");
    expect(service).toContain("operationalLocalDate");
    expect(service).not.toContain("currentPurchaseCycle");
    expect(detail).toContain("pricingStalePurchaseMessage(analysis)");
    expect(detail).not.toContain("dateLabel(analysis.officialCost.purchasedAt)");
  });

  it("remonta o detalhe ao trocar o produto selecionado e exibe foto do produto", async () => {
    const [workspace, detail] = await Promise.all([
      readFile("src/modules/pricing/analysis/pricing-workspace.tsx", "utf8"),
      readFile("src/modules/pricing/analysis/pricing-detail.tsx", "utf8"),
    ]);
    expect(workspace).toContain("<PricingDetail key={selected.id} analysis={selected} />");
    expect(detail).toContain("<ProductPhoto");
    expect(detail).toContain('thumbnailClassName="manager-photo-thumb"');
    expect(detail).not.toContain('<span className="manager-placeholder"');
  });

  it("não utiliza suggested_price como fallback para preço decidido", async () => {
    const repository = await readFile("src/modules/pricing/analysis/repository.ts", "utf8");
    expect(repository).not.toMatch(/COALESCE\s*\([^)]*suggested_price[^)]*\)\s*::text\s*AS\s*"(?:reviewDecidedPrice|decidedPrice)"/i);
    expect(repository).not.toMatch(/decidedPrice:\s*[^,\n]*reviewSuggestedPrice/);
    expect(repository).not.toMatch(/appliedPrice:\s*[^,\n]*reviewSuggestedPrice/);
  });

  it("restringe a impressão a mudanças revisadas da rodada atual e mantém o painel desktop sticky", async () => {
    const [page, domain, managerStyles, shellStyles] = await Promise.all([
      readFile("src/app/gestor/precificacao/impressao/page.tsx", "utf8"),
      readFile("src/modules/pricing/analysis/domain.ts", "utf8"),
      readFile("src/app/gestor/styles.css", "utf8"),
      readFile("src/modules/navigation/operational-shell.css", "utf8"),
    ]);
    expect(page).toContain("pricingPrintRows");
    expect(page).not.toContain('analysis.status !== "REVIEWED"');
    expect(domain).toContain('analysis.status !== "REVIEWED"');
    expect(domain).toContain("hasReferenceCycleCostChange(analysis)");
    expect(domain).toContain("reviewCoversCurrentOfficialCost(analysis)");
    expect(domain).toContain("review.decidedPrice ?? review.appliedPrice");
    expect(managerStyles).toMatch(/@media \(min-width: 1181px\)[\s\S]*position: sticky/);
    expect(shellStyles).not.toContain("brightness(0) invert(1)");
  });

  it("mantém o painel de produtos sticky no desktop e a tabela de produtos compacta", async () => {
    const [productWorkspace, managerStyles] = await Promise.all([
      readFile("src/modules/pricing/parameters/product-workspace.tsx", "utf8"),
      readFile("src/app/gestor/styles.css", "utf8"),
    ]);
    expect(productWorkspace).toContain('className="manager-two-column product-columns"');
    expect(productWorkspace).toContain('className="manager-table manager-product-table"');
    expect(managerStyles).toMatch(
      /\.product-columns\s*>\s*\.manager-editor[\s\S]*?position:\s*sticky[\s\S]*?top:\s*(?:14|18)px[\s\S]*?overflow-y:\s*auto/,
    );
    expect(managerStyles).toMatch(/\.manager-product-table\s+th,\s*\.manager-product-table\s+td[\s\S]*?padding:\s*5px\s+6px/);
    expect(managerStyles).toMatch(/\.manager-product-table\s+\.manager-icon-button[\s\S]*?height:\s*26px/);
    expect(managerStyles).toMatch(/\.manager-product-table\s+\.manager-status-button[\s\S]*?height:\s*26px/);
  });

  it("renderiza preview de gerenciamento de foto com contain sem afetar miniaturas da lista ou precificação", async () => {
    const [productPhotoComponent, productEditor, managerStyles] = await Promise.all([
      readFile("src/components/product-photo.tsx", "utf8"),
      readFile("src/modules/pricing/parameters/product-editor.tsx", "utf8"),
      readFile("src/app/gestor/styles.css", "utf8"),
    ]);

    // Contratos de código fonte
    expect(productPhotoComponent).toContain('variant?: ProductPhotoVariant');
    expect(productPhotoComponent).toContain('fit?: "cover" | "contain"');
    expect(productPhotoComponent).toContain('variant = "thumb"');
    expect(productEditor).toContain('variant="preview"');
    expect(productEditor).toContain('fit="contain"');
    expect(managerStyles).toMatch(/\.manager-photo-preview-wrap\s+img[\s\S]*?object-fit:\s*contain\s*!important/);
    expect(managerStyles).toMatch(/\.manager-photo-preview-wrap\s+img[\s\S]*?width:\s*100%\s*!important/);

    // Estrutura DOM renderizada: Preview (sem crop, 100% responsivo, contain, sem px fixo inline)
    const previewHtml = renderToStaticMarkup(
      React.createElement(ProductPhoto, {
        productId: "5fbccc06-83e3-47ca-bbab-4701811eeedc",
        photoKey: "test-photo-key",
        productName: "ABACAXI UN",
        size: "xl",
        variant: "preview",
        fit: "contain",
      }),
    );
    expect(previewHtml).toContain("product-photo-img--preview");
    expect(previewHtml).toContain("object-fit:contain");
    expect(previewHtml).toContain("object-position:center");
    expect(previewHtml).toContain("width:100%");
    expect(previewHtml).toContain("height:100%");
    expect(previewHtml).not.toContain("width:120px");
    expect(previewHtml).not.toContain("aspect-ratio");

    // Estrutura DOM renderizada: Placeholder de preview
    const previewPlaceholderHtml = renderToStaticMarkup(
      React.createElement(ProductPhoto, {
        productName: "PRODUTO SEM FOTO",
        variant: "preview",
      }),
    );
    expect(previewPlaceholderHtml).toContain("product-photo-placeholder--preview");
    expect(previewPlaceholderHtml).toContain("width:55%");
    expect(previewPlaceholderHtml).toContain("height:55%");

    // Estrutura DOM renderizada: Thumbnail de lista/tabela/precificação (preserva 100% cover e tamanho fixo)
    const thumbHtml = renderToStaticMarkup(
      React.createElement(ProductPhoto, {
        productId: "5fbccc06-83e3-47ca-bbab-4701811eeedc",
        photoKey: "test-photo-key",
        productName: "ABACAXI UN",
        size: 36,
        thumbnailClassName: "manager-photo-thumb",
      }),
    );
    expect(thumbHtml).toContain('class="manager-photo-thumb"');
    expect(thumbHtml).toContain("object-fit:cover");
    expect(thumbHtml).toContain("width:36px");
    expect(thumbHtml).toContain("height:36px");
    expect(thumbHtml).toContain("aspect-ratio:1 / 1");
    expect(thumbHtml).not.toContain("product-photo-img--preview");
  });

  it("compacta a tabela de lançamento de custos no desktop e mantém o cartão compacto no celular", async () => {
    const costStyles = await readFile("src/app/comprador/custos/styles.css", "utf8");

    // 1. Regras compactas delimitadas exclusivamente ao desktop (min-width: 901px)
    expect(costStyles).toMatch(/@media \(min-width:\s*901px\)[\s\S]*?\.cost-table/);

    // 2. Tabela desktop compacta: thumbnail 28px, inputs e toggles compactos
    const desktopMatch = costStyles.match(/@media \(min-width:\s*901px\)[\s\S]*?(?=@media \(max-width:\s*900px\))/);
    expect(desktopMatch).not.toBeNull();
    const desktopCss = desktopMatch![0];

    expect(desktopCss).toMatch(/\.cost-table\s+\.cost-thumbnail[\s\S]*?width:\s*28px/);
    expect(desktopCss).toMatch(/\.cost-table\s+\.cost-thumbnail[\s\S]*?height:\s*28px/);
    expect(desktopCss).toMatch(/\.cost-table\s+\.cost-input[\s\S]*?height:\s*28px/);
    expect(desktopCss).toMatch(/\.cost-table\s+\.cost-basis-toggle[\s\S]*?min-height:\s*auto/);
    expect(desktopCss).toMatch(/\.cost-table\s+\.purchase-toggle[\s\S]*?display:\s*inline-flex/);
    expect(desktopCss).toMatch(/\.cost-metrics[\s\S]*?padding:\s*6px\s+12px/);

    // 3. Layout mobile homologado preservado intacto (max-width: 900px e max-width: 600px)
    const mobileMatch = costStyles.match(/@media \(max-width:\s*900px\)[\s\S]*/);
    expect(mobileMatch).not.toBeNull();
    const mobileCss = mobileMatch![0];

    // Layout compacto aprovado em 02/11/2026: máximo de produtos por tela no celular.
    expect(mobileCss).toMatch(/\.cost-metrics\s*\{\s*display:\s*none/);
    expect(mobileCss).toMatch(/\.cost-card\s*\{[\s\S]*?grid-template-areas/);
    expect(mobileCss).toMatch(/\.cost-card-summary\s*>\s*\.cost-thumbnail[\s\S]*?width:\s*46px/);
    expect(mobileCss).toMatch(/\.cost-card-summary\s*>\s*\.cost-thumbnail[\s\S]*?height:\s*46px/);
    // Campo de custo com fonte >= 16px (evita zoom automático no iPhone).
    expect(mobileCss).toMatch(/\.cost-card-fields\s+\.cost-input\s*\{[\s\S]*?font-size:\s*18px/);
    expect(mobileCss).toMatch(/\.cost-card-fields\s+\.purchase-toggle\s*\{[\s\S]*?width:\s*100%/);
  });
});
