"use client";

import { useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { formatPricingNumber } from "../analysis/domain";
import { createProductAction, saveProductPricingAction } from "./actions";
import { uploadProductPhotoAction, removeProductPhotoAction } from "@/modules/catalog/actions";
import { ProductPhoto } from "@/components/product-photo";
import { ProductSuppliersSection } from "./product-suppliers-section";
import type { PricingProduct, PricingSettings } from "./domain";

type EditorTab = "dados" | "fornecedores" | "precificacao" | "foto";

type Props = {
  product?: PricingProduct;
  settings: PricingSettings;
  onSaved?: (product: PricingProduct) => void;
  onCreated?: (product: PricingProduct) => void;
  onCancel?: () => void;
};

export function ProductPricingEditor({ product, settings, onSaved, onCreated, onCancel }: Props) {
  const router = useRouter();
  const [erpCode, setErpCode] = useState(product ? String(product.erpCode) : "");
  const [name, setName] = useState(product?.name ?? "");
  const [catalogUnit, setCatalogUnit] = useState(product?.catalogUnit ?? "KG");
  const [purchaseFormat, setPurchaseFormat] = useState(product?.purchaseFormat ?? "CX");
  const [exclusiveSupplier, setExclusiveSupplier] = useState(product?.exclusiveSupplier ?? false);
  const [isPackaged, setIsPackaged] = useState(product?.isPackaged ?? false);
  const [variableBoxWeight, setVariableBoxWeight] = useState(product?.variableBoxWeight ?? false);
  const [saleUnit, setSaleUnit] = useState(product?.saleUnit ?? "KG");
  const [conversion, setConversion] = useState(product ? formatPricingNumber(product.conversionQuantity) : "1");
  const [loss, setLoss] = useState(product ? formatPricingNumber(product.beneficiationLossPercent) : "0");
  const [specific, setSpecific] = useState(product?.specificMarginPercent !== null && product !== undefined);
  const [margin, setMargin] = useState(product?.specificMarginPercent ? formatPricingNumber(product.specificMarginPercent) : formatPricingNumber(settings.defaultMarginPercent));
  const [version, setVersion] = useState(product?.version ?? 1);
  const [productVersion, setProductVersion] = useState(product?.productVersion ?? 1);
  const [photoKey, setPhotoKey] = useState<string | null>(product?.photoKey ?? null);
  const [photoUpdatedAt, setPhotoUpdatedAt] = useState<string | null>(product?.photoUpdatedAt ?? null);
  const [photoLoading, setPhotoLoading] = useState(false);
  const [photoFeedback, setPhotoFeedback] = useState<{ error: boolean; message: string } | null>(null);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [confirmedFormatConversion, setConfirmedFormatConversion] = useState(false);
  const [feedback, setFeedback] = useState<{ error: boolean; message: string } | null>(null);
  const [pending, startTransition] = useTransition();
  const [tab, setTab] = useState<EditorTab>("dados");
  const [supplierCount, setSupplierCount] = useState<number | null>(null);
  const formatChanged = Boolean(product && purchaseFormat.trim().toLocaleUpperCase("pt-BR") !== product.purchaseFormat);

  function load(current: PricingProduct) {
    setErpCode(String(current.erpCode));
    setName(current.name);
    setCatalogUnit(current.catalogUnit);
    setPurchaseFormat(current.purchaseFormat);
    setExclusiveSupplier(current.exclusiveSupplier);
    setIsPackaged(current.isPackaged ?? false);
    setVariableBoxWeight(current.variableBoxWeight ?? false);
    setSaleUnit(current.saleUnit);
    setConversion(formatPricingNumber(current.conversionQuantity));
    setLoss(formatPricingNumber(current.beneficiationLossPercent));
    setSpecific(current.specificMarginPercent !== null);
    setMargin(formatPricingNumber(current.specificMarginPercent ?? settings.defaultMarginPercent));
    setVersion(current.version);
    setProductVersion(current.productVersion);
    setPhotoKey(current.photoKey);
    setPhotoUpdatedAt(current.photoUpdatedAt);
    setConfirmedFormatConversion(false);
  }

  const [prevPropVersion, setPrevPropVersion] = useState(product?.productVersion);
  const [prevPropId, setPrevPropId] = useState(product?.id);
  if (product && (product.id !== prevPropId || product.productVersion !== prevPropVersion)) {
    setPrevPropId(product.id);
    setPrevPropVersion(product.productVersion);
    setProductVersion(product.productVersion);
    setPhotoKey(product.photoKey);
    setPhotoUpdatedAt(product.photoUpdatedAt);
  }

  async function handlePhotoUpload(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file || !product) return;

    if (file.size > 5 * 1024 * 1024) {
      setPhotoFeedback({ error: true, message: "A foto deve ter no máximo 5 MB." });
      if (fileInputRef.current) fileInputRef.current.value = "";
      return;
    }

    setPhotoLoading(true);
    setPhotoFeedback(null);

    try {
      const formData = new FormData();
      formData.append("productId", product.id);
      formData.append("expectedVersion", String(productVersion));
      formData.append("file", file);

      const result = await uploadProductPhotoAction(formData);
      if (result.status === "success") {
        setPhotoKey(result.value.photoKey);
        setPhotoUpdatedAt(result.value.photoUpdatedAt);
        setProductVersion(result.value.version);
        setPhotoFeedback({ error: false, message: "Foto enviada com sucesso." });
        router.refresh();
        if (onSaved) {
          onSaved({
            ...product,
            photoKey: result.value.photoKey,
            photoUpdatedAt: result.value.photoUpdatedAt,
            productVersion: result.value.version,
          });
        }
      } else {
        if (result.status === "conflict") {
          router.refresh();
        }
        setPhotoFeedback({ error: true, message: result.message });
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes("Failed to find Server Action")) {
        setPhotoFeedback({
          error: true,
          message: "A aplicação foi atualizada no servidor. Recarregue a página (F5) para continuar.",
        });
      } else {
        const message = err instanceof Error ? err.message : "Erro inesperado ao enviar foto.";
        setPhotoFeedback({ error: true, message });
      }
    } finally {
      setPhotoLoading(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  }

  async function handlePhotoRemove() {
    if (!product) return;

    setPhotoLoading(true);
    setPhotoFeedback(null);
    setShowDeleteConfirm(false);

    try {
      const result = await removeProductPhotoAction({
        productId: product.id,
        expectedVersion: productVersion,
      });
      if (result.status === "success") {
        setPhotoKey(null);
        setPhotoUpdatedAt(result.value.photoUpdatedAt);
        setProductVersion(result.value.version);
        setPhotoFeedback({ error: false, message: "Foto removida com sucesso." });
        router.refresh();
        if (onSaved) {
          onSaved({
            ...product,
            photoKey: null,
            photoUpdatedAt: result.value.photoUpdatedAt,
            productVersion: result.value.version,
          });
        }
      } else {
        if (result.status === "conflict") {
          router.refresh();
        }
        setPhotoFeedback({ error: true, message: result.message });
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes("Failed to find Server Action")) {
        setPhotoFeedback({
          error: true,
          message: "A aplicação foi atualizada no servidor. Recarregue a página (F5) para continuar.",
        });
      } else {
        const message = err instanceof Error ? err.message : "Erro inesperado ao remover foto.";
        setPhotoFeedback({ error: true, message });
      }
    } finally {
      setPhotoLoading(false);
    }
  }

  function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    startTransition(async () => {
      const fields = {
        erpCode: Number(erpCode),
        name: name.trim(),
        catalogUnit: catalogUnit.trim(),
        purchaseFormat: purchaseFormat.trim(),
        exclusiveSupplier,
        isPackaged,
        variableBoxWeight,
        saleUnit: saleUnit.trim(),
        conversionQuantity: conversion,
        beneficiationLossPercent: loss,
        specificMarginPercent: specific ? margin : null,
      };
      const result = product
        ? await saveProductPricingAction({ productId: product.id, ...fields, expectedVersion: version, expectedProductVersion: productVersion, confirmedFormatConversion })
        : await createProductAction(fields);
      if (result.status === "success") {
        load(result.value);
        setFeedback({ error: false, message: product ? "Alterações salvas." : "Produto cadastrado." });
        if (product) {
          router.refresh();
          onSaved?.(result.value);
        } else if (onCreated) {
          onCreated(result.value);
        } else {
          router.push(`/gestor/produtos/${result.value.id}`);
        }
      } else {
        if (result.status === "conflict") {
          load(result.value);
          onSaved?.(result.value);
        }
        setFeedback({ error: true, message: result.message });
      }
    });
  }

  const dirty = product
    ? erpCode !== String(product.erpCode) ||
      name !== product.name ||
      catalogUnit !== product.catalogUnit ||
      purchaseFormat !== product.purchaseFormat ||
      isPackaged !== (product.isPackaged ?? false) ||
      variableBoxWeight !== (product.variableBoxWeight ?? false) ||
      saleUnit !== product.saleUnit ||
      conversion !== formatPricingNumber(product.conversionQuantity) ||
      loss !== formatPricingNumber(product.beneficiationLossPercent) ||
      specific !== (product.specificMarginPercent !== null) ||
      (specific && margin !== formatPricingNumber(product.specificMarginPercent ?? settings.defaultMarginPercent))
    : true;

  function undo() {
    if (!product) return;
    load(product);
    setFeedback(null);
  }

  /** Campo obrigatório vazio numa aba escondida: abre a aba dele. */
  function revealInvalid(event: React.FormEvent<HTMLFormElement>) {
    const panel = (event.target as HTMLElement).closest<HTMLElement>("[data-editor-tab]");
    const target = panel?.dataset.editorTab as EditorTab | undefined;
    if (target && target !== tab) setTab(target);
  }

  const tabs: { id: EditorTab; label: string; disabled?: boolean }[] = [
    { id: "dados", label: "Dados" },
    { id: "fornecedores", label: supplierCount === null ? "Fornecedores" : `Fornecedores (${supplierCount})`, disabled: !product },
    { id: "precificacao", label: "Precificação" },
    { id: "foto", label: "Foto", disabled: !product },
  ];

  const status = product?.conversionOrigin === "PROVISIONAL" ? "Conversão padrão" : product?.conversionOrigin === "UNIT" ? "Unitário" : "Configurado";
  const displayTitle = product ? product.name : (name.trim() || "Novo produto");
  const displayErp = product ? `ERP: ${erpCode || product.erpCode}` : erpCode ? `ERP: ${erpCode}` : "Cadastro mestre e precificação inicial";

  return <section className="manager-editor" aria-label={product ? `Editar ${product.name}` : "Cadastrar novo produto"}>
    <header className="manager-editor__title">
      <div className="manager-product-identity">
        {product ? (
          <ProductPhoto
            productId={product.id}
            photoKey={photoKey}
            photoUpdatedAt={photoUpdatedAt}
            productName={displayTitle}
            size="md"
          />
        ) : (
          <span className="manager-placeholder" aria-hidden="true">◌</span>
        )}
        <div>
          <h2>{displayTitle}</h2>
          <p>{displayErp}</p>
        </div>
      </div>
      {product ? <span className={`manager-badge manager-badge--${product.conversionOrigin.toLowerCase()}`}>{status}</span> : null}
    </header>
    <div className="manager-editor__tabs" role="tablist" aria-label="Partes do cadastro">
      {tabs.map((item) => (
        <button
          key={item.id}
          type="button"
          role="tab"
          id={`editor-tab-${item.id}`}
          aria-selected={tab === item.id}
          aria-controls={`editor-panel-${item.id}`}
          disabled={item.disabled}
          title={item.disabled ? "Cadastre o produto primeiro" : undefined}
          onClick={() => setTab(item.id)}
        >
          {item.label}
        </button>
      ))}
    </div>
    <form className="manager-form manager-editor__form" onSubmit={submit} onInvalidCapture={revealInvalid}>
      <div className="manager-editor__body">
      <fieldset className="manager-form-section" data-editor-tab="dados" id="editor-panel-dados" role="tabpanel" aria-labelledby="editor-tab-dados" hidden={tab !== "dados"}>
        <legend className="visually-hidden">Dados do produto</legend>
        <div className="manager-form-grid">
          <label htmlFor="product-erp-code">
            <span>Código ERP</span>
            <input
              id="product-erp-code"
              name="erpCode"
              type="number"
              min="1"
              required
              placeholder="Ex.: 1234"
              value={erpCode}
              onChange={(event) => setErpCode(event.target.value)}
            />
          </label>
          <label htmlFor="product-name">
            <span>Nome</span>
            <input
              id="product-name"
              name="name"
              type="text"
              required
              minLength={2}
              maxLength={200}
              autoComplete="off"
              placeholder="Nome do produto"
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
        </div>
        <div className="manager-form-grid">
          <label htmlFor="product-catalog-unit">
            <span>Unidade do catálogo/pedido</span>
            <input
              id="product-catalog-unit"
              name="catalogUnit"
              type="text"
              required
              maxLength={16}
              autoComplete="off"
              placeholder="Ex.: KG, CX, UND"
              value={catalogUnit}
              onChange={(event) => setCatalogUnit(event.target.value)}
            />
          </label>
          <label htmlFor="product-purchase-format">
            <span>Formato de compra</span>
            <input
              id="product-purchase-format"
              name="purchaseFormat"
              type="text"
              required
              maxLength={16}
              autoComplete="off"
              placeholder="Ex.: CX, SAC, BDJ"
              value={purchaseFormat}
              onChange={(event) => {
                setPurchaseFormat(event.target.value);
                setConfirmedFormatConversion(false);
              }}
            />
          </label>
        </div>
        <label className="manager-check" htmlFor="product-packaged">
          <input
            id="product-packaged"
            name="isPackaged"
            type="checkbox"
            checked={isPackaged}
            onChange={(event) => setIsPackaged(event.target.checked)}
          />
          <span>
            Embalado (seção Embalados)
            <small className="manager-check__hint">Aparece no fim das listas de Pedido, Consolidado, Custos, Destinação, Conferência, Perdas e Fechamento.</small>
          </span>
        </label>
        <label className="manager-check" htmlFor="product-variable-box-weight">
          <input
            id="product-variable-box-weight"
            name="variableBoxWeight"
            type="checkbox"
            checked={variableBoxWeight}
            onChange={(event) => setVariableBoxWeight(event.target.checked)}
          />
          <span>
            Peso variável da caixa
            <small className="manager-check__hint">A caixa muda de peso de uma compra para outra (ex.: goiaba, maçã argentina). O comprador confirma o peso no Lançamento de Custos antes de marcar como comprado, e a precificação usa esse peso. Vale para produto comprado em caixa e vendido em KG.</small>
          </span>
        </label>
        {product ? <p className="manager-editor__note">Fornecedor exclusivo é marcado na aba <strong>Fornecedores</strong>.</p> : null}
      </fieldset>
      {product ? (
        <div data-editor-tab="fornecedores" id="editor-panel-fornecedores" role="tabpanel" aria-labelledby="editor-tab-fornecedores" hidden={tab !== "fornecedores"}>
          <ProductSuppliersSection
            productId={product.id}
            erpCode={product.erpCode}
            productName={product.name}
            onExclusiveChanged={setExclusiveSupplier}
            onCountChanged={setSupplierCount}
            productBoxKg={
              product.purchaseFormat.trim().toUpperCase() !== "KG" && product.saleUnit.trim().toUpperCase() === "KG"
                ? Number(product.conversionQuantity) > 0
                  ? String(Number(product.conversionQuantity))
                  : null
                : undefined
            }
          />
        </div>
      ) : null}
      <fieldset className="manager-form-section manager-photo-section" data-editor-tab="foto" id="editor-panel-foto" role="tabpanel" aria-labelledby="editor-tab-foto" hidden={tab !== "foto"}>
        <legend className="visually-hidden">Foto do produto</legend>
        {product ? (
          <div className="manager-photo-manager">
            <div className="manager-photo-preview-wrap">
              <ProductPhoto
                productId={product.id}
                photoKey={photoKey}
                photoUpdatedAt={photoUpdatedAt}
                productName={product.name}
                size="xl"
                variant="preview"
                fit="contain"
              />
            </div>
            <div className="manager-photo-controls">
              <p className="manager-photo-help">
                Formatos aceitos: JPEG, PNG ou WebP. Tamanho máximo: 5 MB.<br />
                A imagem é redimensionada automaticamente para até 600×600 e otimizada em WebP.
              </p>
              <div className="manager-photo-actions">
                <label className="manager-secondary manager-file-label" aria-disabled={photoLoading}>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="image/jpeg,image/png,image/webp"
                    disabled={photoLoading}
                    onChange={handlePhotoUpload}
                    className="manager-file-input"
                  />
                  {photoLoading ? "Enviando…" : photoKey ? "Alterar foto" : "Adicionar foto"}
                </label>
                {photoKey ? (
                  showDeleteConfirm ? (
                    <div className="manager-photo-confirm-dialog" role="alertdialog" aria-labelledby="confirm-delete-title">
                      <p id="confirm-delete-title">Deseja realmente remover a foto deste produto?</p>
                      <div className="manager-photo-confirm-actions">
                        <button
                          type="button"
                          className="manager-danger"
                          disabled={photoLoading}
                          onClick={handlePhotoRemove}
                        >
                          Confirmar remoção
                        </button>
                        <button
                          type="button"
                          className="manager-secondary"
                          disabled={photoLoading}
                          onClick={() => setShowDeleteConfirm(false)}
                        >
                          Cancelar
                        </button>
                      </div>
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="manager-secondary manager-button-remove-photo"
                      disabled={photoLoading}
                      onClick={() => setShowDeleteConfirm(true)}
                    >
                      Remover foto
                    </button>
                  )
                ) : null}
              </div>
              {photoFeedback ? (
                <p
                  role="status"
                  className={
                    photoFeedback.error
                      ? "manager-feedback manager-feedback--error"
                      : "manager-feedback manager-feedback--success"
                  }
                >
                  {photoFeedback.message}
                </p>
              ) : null}
            </div>
          </div>
        ) : (
          <div className="manager-photo-disabled-notice">
            <span className="manager-placeholder" aria-hidden="true" style={{ fontSize: "1.5rem" }}>📷</span>
            <p>Cadastre o produto primeiro para adicionar uma foto.</p>
          </div>
        )}
      </fieldset>
      <fieldset className="manager-form-section" data-editor-tab="precificacao" id="editor-panel-precificacao" role="tabpanel" aria-labelledby="editor-tab-precificacao" hidden={tab !== "precificacao"}>
        <legend className="visually-hidden">Parâmetros de precificação</legend>
        <div className="manager-form-grid">
          <label htmlFor="product-sale-unit">
            <span>Unidade de venda</span>
            <input
              id="product-sale-unit"
              name="saleUnit"
              type="text"
              required
              maxLength={16}
              autoComplete="off"
              value={saleUnit}
              onChange={(event) => setSaleUnit(event.target.value)}
            />
          </label>
          <label htmlFor="product-conversion">
            <span>Quantidade de conversão</span>
            <span className="manager-input-group">
              <input
                id="product-conversion"
                name="conversionQuantity"
                required
                inputMode="decimal"
                value={conversion}
                onChange={(event) => setConversion(event.target.value)}
              />
              <em>{saleUnit}</em>
            </span>
          </label>
        </div>
        {formatChanged ? (
          <label className="manager-confirmation" htmlFor="product-confirm-conversion">
            <input
              id="product-confirm-conversion"
              name="confirmConversion"
              type="checkbox"
              required
              checked={confirmedFormatConversion}
              onChange={(event) => setConfirmedFormatConversion(event.target.checked)}
            />
            Revisei e confirmo a conversão para o novo formato de compra.
          </label>
        ) : null}
        <label htmlFor="product-loss">
          <span>Perda média de beneficiamento</span>
          <span className="manager-input-group">
            <input
              id="product-loss"
              name="beneficiationLossPercent"
              required
              inputMode="decimal"
              value={loss}
              onChange={(event) => setLoss(event.target.value)}
            />
            <em>%</em>
          </span>
        </label>
        <fieldset className="manager-margin-options">
          <legend>Margem</legend>
          <label>
            <input type="radio" name="margin-origin" checked={!specific} onChange={() => setSpecific(false)} />
            Usar margem padrão do FLV ({formatPricingNumber(settings.defaultMarginPercent)}%)
          </label>
          <label>
            <input type="radio" name="margin-origin" checked={specific} onChange={() => setSpecific(true)} />
            Margem específica{" "}
            <span className="manager-input-group">
              <input
                aria-label="Margem específica"
                inputMode="decimal"
                disabled={!specific}
                value={margin}
                onChange={(event) => setMargin(event.target.value)}
              />
              <em>%</em>
            </span>
          </label>
        </fieldset>
      </fieldset>
      </div>
      <footer className="manager-editor__footer">
        <div className="manager-editor__status">
          {feedback && (feedback.error || !(product && dirty)) ? (
            <p role="status" className={feedback.error ? "manager-feedback manager-feedback--error" : "manager-feedback manager-feedback--success"}>{feedback.message}</p>
          ) : product && dirty ? (
            <span className="manager-editor__dirty" role="status">● Alterações não salvas</span>
          ) : null}
        </div>
        <div className="manager-editor__actions">
          {onCancel ? <button type="button" className="manager-secondary" onClick={onCancel}>Cancelar</button> : null}
          {product ? <button type="button" className="manager-secondary" disabled={!dirty || pending} onClick={undo}>Desfazer</button> : null}
          <button className="manager-primary" disabled={pending || (Boolean(product) && !dirty)}>{pending ? "Salvando…" : product ? "Salvar" : "Cadastrar produto"}</button>
        </div>
      </footer>
    </form>
  </section>;
}
