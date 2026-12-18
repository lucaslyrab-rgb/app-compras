import Link from "next/link";
import { Fragment } from "react";
import "./loss-dashboard.css";
import { ProductPhoto } from "@/components/product-photo";
import { ManagerLossCancel } from "./manager-loss-cancel";
import type { StoreLossRecord } from "./domain";
import type { LossManagementKpis, LossProductGroup } from "./repository";

export const DEFAULT_LOSS_PAGE_SIZE = 50;

/** "itens": perdas agrupadas por produto; "lancamentos": cada lançamento. */
export type LossView = "itens" | "lancamentos";

export function parseLossView(raw: string | undefined, fallback: LossView): LossView {
  return raw === "itens" || raw === "lancamentos" ? raw : fallback;
}

const formatDateTime = (value: string) =>
  new Intl.DateTimeFormat("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }).format(new Date(value));
const LOAD_MORE_STEP = 50;

type StoreOption = {
  id: string;
  name: string;
};

type LossFilters = {
  storeId?: string;
  startDate?: string;
  endDate?: string;
  search?: string;
  view?: LossView;
  item?: string;
};

function buildQuery(filters: LossFilters, extra: Record<string, string | number | undefined> = {}): string {
  const params = new URLSearchParams();
  if (filters.storeId) params.set("storeId", filters.storeId);
  if (filters.startDate) params.set("startDate", filters.startDate);
  if (filters.endDate) params.set("endDate", filters.endDate);
  if (filters.search) params.set("search", filters.search);
  if (filters.view) params.set("ver", filters.view);
  if (filters.item) params.set("item", filters.item);
  for (const [key, value] of Object.entries(extra)) {
    if (value !== undefined && value !== "") params.set(key, String(value));
  }
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

export function LossDashboardWorkspace({
  basePath,
  stores,
  losses,
  kpis,
  totalMatching,
  pageSize,
  filters,
  canCancel = false,
  view,
  defaultView,
  groups,
  openItem,
  itemLosses = [],
  storeScope,
}: {
  /** Item aberto na visão agrupada: seus lançamentos aparecem logo abaixo dele. */
  openItem?: string;
  itemLosses?: StoreLossRecord[];
  canCancel?: boolean;
  view: LossView;
  /** Visão aberta sem o parâmetro "ver" na URL. */
  defaultView: LossView;
  /** Perdas agrupadas por item (só na visão "itens"). */
  groups: LossProductGroup[] | null;
  /** Consulta da própria loja: sem filtro nem ranking de lojas. */
  storeScope?: { storeName: string };
  basePath: string;
  stores: StoreOption[];
  losses: StoreLossRecord[];
  kpis: LossManagementKpis;
  totalMatching: number;
  pageSize: number;
  filters: LossFilters;
}) {
  const hasActiveFilters = Boolean(filters.storeId || filters.startDate || filters.endDate || filters.search);
  // A visão só vai para a URL quando difere da padrão desta tela.
  const urlView = (target: LossView) => (target === defaultView ? undefined : target);
  const queryFilters = { ...filters, view: urlView(view) };
  const hasMore = totalMatching > losses.length;
  const loadMoreHref = `${basePath}${buildQuery(queryFilters, { limit: pageSize + LOAD_MORE_STEP })}`;
  const showAll = view === "lancamentos";
  const toggleHref = `${basePath}${buildQuery({ ...filters, view: urlView(showAll ? "itens" : "lancamentos") })}`;
  const showStore = !storeScope;
  const entryColumns = (showStore ? 7 : 6) + (canCancel ? 1 : 0);
  const groupColumns = showStore ? 6 : 5;
  const itemHref = (productId: string) =>
    `${basePath}${buildQuery({ ...filters, view: urlView(view), item: productId === openItem ? undefined : productId })}#item-${productId}`;

  return (
    <div style={{ maxWidth: 1200, margin: "0 auto", padding: "20px 16px" }}>
      {/* Título */}
      <div style={{ marginBottom: 20 }}>
        <h1 style={{ fontSize: 24, fontWeight: 800, color: "#004737", margin: 0 }}>
          🗑️ Consulta de Perdas e Descarte FLV
        </h1>
        <p style={{ fontSize: 13, color: "#64748b", margin: "4px 0 0" }}>
          {storeScope
            ? `Quebras, avarias e descartes lançados pela ${storeScope.storeName}.`
            : "Acompanhamento consolidado de quebras, avarias e descartes registrados pelas lojas."}
        </p>
      </div>

      {/* Barra de Filtros: formulário GET - os filtros são sempre resolvidos no
          servidor contra todo o período, nunca apenas sobre a página já carregada. */}
      <form
        method="get"
        action={basePath}
        style={{
          background: "#ffffff",
          borderRadius: 12,
          padding: 16,
          border: "1px solid #cbd5e1",
          boxShadow: "0 1px 3px rgba(0,0,0,0.05)",
          marginBottom: 20,
          display: "flex",
          flexWrap: "wrap",
          gap: 14,
          alignItems: "flex-end",
        }}
      >
        {urlView(view) ? <input type="hidden" name="ver" value={view} /> : null}
        {showStore ? <div style={{ minWidth: 180, flex: 1 }}>
          <label style={{ display: "block", fontSize: 11, fontWeight: 700, color: "#475569", marginBottom: 4 }}>
            LOJA:
          </label>
          <select
            name="storeId"
            defaultValue={filters.storeId ?? ""}
            style={{
              width: "100%",
              padding: "8px 10px",
              borderRadius: 6,
              border: "1px solid #cbd5e1",
              fontSize: 13,
              fontWeight: 600,
            }}
          >
            <option value="">Todas as Lojas ({stores.length})</option>
            {stores.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </div> : null}

        <div style={{ minWidth: 140 }}>
          <label style={{ display: "block", fontSize: 11, fontWeight: 700, color: "#475569", marginBottom: 4 }}>
            DATA INICIAL:
          </label>
          <input
            type="date"
            name="startDate"
            defaultValue={filters.startDate ?? ""}
            style={{ width: "100%", padding: "7px 10px", borderRadius: 6, border: "1px solid #cbd5e1", fontSize: 13 }}
          />
        </div>

        <div style={{ minWidth: 140 }}>
          <label style={{ display: "block", fontSize: 11, fontWeight: 700, color: "#475569", marginBottom: 4 }}>
            DATA FINAL:
          </label>
          <input
            type="date"
            name="endDate"
            defaultValue={filters.endDate ?? ""}
            style={{ width: "100%", padding: "7px 10px", borderRadius: 6, border: "1px solid #cbd5e1", fontSize: 13 }}
          />
        </div>

        <div style={{ minWidth: 200, flex: 1 }}>
          <label style={{ display: "block", fontSize: 11, fontWeight: 700, color: "#475569", marginBottom: 4 }}>
            BUSCA DE PRODUTO:
          </label>
          <input
            type="search"
            name="search"
            defaultValue={filters.search ?? ""}
            placeholder="Nome ou ERP..."
            style={{ width: "100%", padding: "8px 10px", borderRadius: 6, border: "1px solid #cbd5e1", fontSize: 13 }}
          />
        </div>

        <button
          type="submit"
          className="btn"
          style={{ fontSize: 12, padding: "8px 16px", minHeight: 36, borderRadius: 6, fontWeight: 700 }}
        >
          Filtrar
        </button>

        {hasActiveFilters && (
          <Link href={`${basePath}${buildQuery({ view: urlView(view) })}`} className="btn btn--secondary" style={{ fontSize: 12, padding: "8px 12px", minHeight: 36, borderRadius: 6, textDecoration: "none", display: "inline-flex", alignItems: "center" }}>
            Limpar Filtros
          </Link>
        )}
      </form>

      {/* Cards de KPIs, calculados sobre todo o período filtrado (não apenas a página exibida) */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
          gap: 14,
          marginBottom: 20,
        }}
      >
        <div style={{ background: "#ffffff", borderRadius: 10, padding: 16, border: "1px solid #e2e8f0", borderLeft: "5px solid #006b4f", boxShadow: "0 1px 2px rgba(0,0,0,0.04)" }}>
          <div style={{ fontSize: 11, fontWeight: 700, color: "#64748b" }}>TOTAL DE PERDAS NO PERÍODO</div>
          <div style={{ fontSize: 20, fontWeight: 900, color: "#991b1b", marginTop: 4 }}>{kpis.totals.formatted}</div>
          <div style={{ fontSize: 11, color: "#64748b", marginTop: 2 }}>{kpis.totalRecords} lançamentos registrados</div>
        </div>

        {showStore && (["KG", "UND"] as const).map((unit) => (
          <div key={`store-${unit}`} style={{ background: "#ffffff", borderRadius: 10, padding: 16, border: "1px solid #e2e8f0", borderLeft: "5px solid #0284c7", boxShadow: "0 1px 2px rgba(0,0,0,0.04)" }}>
            <div style={{ fontSize: 11, fontWeight: 700, color: "#64748b" }}>LOJA COM MAIOR VOLUME ({unit})</div>
            <div style={{ fontSize: 17, fontWeight: 800, color: "#0f172a", marginTop: 4 }}>
              {kpis.topStoreByUnit[unit]?.storeName ?? "—"}
            </div>
            <div style={{ fontSize: 11, color: "#0284c7", marginTop: 2, fontWeight: 700 }}>
              {kpis.topStoreByUnit[unit] ? `${kpis.topStoreByUnit[unit]!.total.toFixed(2)} ${unit} acumulados` : "Sem registros"}
            </div>
          </div>
        ))}

        {(["KG", "UND"] as const).map((unit) => (
          <div key={`product-${unit}`} style={{ background: "#ffffff", borderRadius: 10, padding: 16, border: "1px solid #e2e8f0", borderLeft: "5px solid #f59e0b", boxShadow: "0 1px 2px rgba(0,0,0,0.04)" }}>
            <div style={{ fontSize: 11, fontWeight: 700, color: "#64748b" }}>PRODUTO COM MAIS DESCARTE ({unit})</div>
            <div style={{ fontSize: 17, fontWeight: 800, color: "#0f172a", marginTop: 4 }}>
              {kpis.topProductByUnit[unit]?.productName ?? "—"}
            </div>
            <div style={{ fontSize: 11, color: "#d97706", marginTop: 2, fontWeight: 700 }}>
              {kpis.topProductByUnit[unit] ? `${kpis.topProductByUnit[unit]!.total.toFixed(2)} ${unit} acumulados` : "Sem registros"}
            </div>
          </div>
        ))}
      </div>

      {/* Chave entre a visão por item e todos os lançamentos */}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10, marginBottom: 10 }}>
        <div>
          <h2 style={{ fontSize: 15, fontWeight: 800, color: "#0f172a", margin: 0 }}>
            {showAll ? "Todos os lançamentos" : "Perdas por item"}
          </h2>
          {!showAll ? (
            <p style={{ fontSize: 12, color: "#64748b", margin: "2px 0 0" }}>
              Cada item soma as perdas do período. Toque no item para ver os lançamentos dele.
            </p>
          ) : null}
        </div>
        <Link
          href={toggleHref}
          role="switch"
          aria-checked={showAll}
          className="loss-view-switch"
          style={{ display: "inline-flex", alignItems: "center", gap: 10, textDecoration: "none", color: "#0f172a", fontSize: 13, fontWeight: 700 }}
        >
          <span
            aria-hidden="true"
            style={{ position: "relative", width: 40, height: 22, borderRadius: 999, background: showAll ? "#006b4f" : "#cbd5e1", transition: "background 0.15s" }}
          >
            <span style={{ position: "absolute", top: 3, left: showAll ? 21 : 3, width: 16, height: 16, borderRadius: "50%", background: "#ffffff", boxShadow: "0 1px 2px rgba(0,0,0,0.25)", transition: "left 0.15s" }} />
          </span>
          Ver todos os lançamentos
        </Link>
      </div>

      {!showAll ? (
        <div style={{ background: "#ffffff", borderRadius: 12, border: "1px solid #cbd5e1", overflow: "hidden", boxShadow: "0 1px 3px rgba(0,0,0,0.05)" }}>
          <div style={{ overflowX: "auto" }}>
            <table className="loss-group-table" style={{ width: "100%", borderCollapse: "collapse", fontSize: 13, textAlign: "left" }}>
              <thead>
                <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0" }}>
                  <th style={{ padding: "12px 14px", fontWeight: 700, color: "#475569" }}>PRODUTO</th>
                  <th style={{ padding: "12px 14px", fontWeight: 700, color: "#475569", textAlign: "right" }}>TOTAL</th>
                  <th style={{ padding: "12px 14px", fontWeight: 700, color: "#475569", textAlign: "right" }}><span className="loss-label-long">LANÇAMENTOS</span><span className="loss-label-short" aria-hidden="true">LANÇ.</span></th>
                  {showStore ? <th className="loss-group-optional" style={{ padding: "12px 14px", fontWeight: 700, color: "#475569", textAlign: "right" }}>LOJAS</th> : null}
                  <th className="loss-group-optional" style={{ padding: "12px 14px", fontWeight: 700, color: "#475569" }}>MOTIVOS</th>
                  <th className="loss-group-optional" style={{ padding: "12px 14px", fontWeight: 700, color: "#475569" }}>ÚLTIMO</th>
                </tr>
              </thead>
              <tbody>
                {!groups || groups.length === 0 ? (
                  <tr>
                    <td colSpan={groupColumns} style={{ padding: 32, textAlign: "center", color: "#64748b" }}>
                      Nenhum registro de perda encontrado para os filtros selecionados.
                    </td>
                  </tr>
                ) : (
                  groups.map((group) => {
                    const open = group.productId === openItem;
                    return (
                    <Fragment key={group.productId}>
                    <tr id={`item-${group.productId}`} style={{ borderBottom: open ? "none" : "1px solid #f1f5f9", background: open ? "#f0fdf4" : undefined }}>
                      <td style={{ padding: "10px 14px" }}>
                        <Link
                          href={itemHref(group.productId)}
                          scroll={false}
                          aria-expanded={open}
                          aria-label={`${open ? "Fechar" : "Ver"} os lançamentos de ${group.productName}`}
                          style={{ display: "flex", alignItems: "center", gap: 10, textDecoration: "none", color: "inherit" }}
                        >
                          <span aria-hidden="true" style={{ width: 22, height: 22, flex: "0 0 22px", display: "inline-flex", alignItems: "center", justifyContent: "center", borderRadius: 6, background: open ? "#006b4f" : "#e2e8f0", color: open ? "#ffffff" : "#334155", fontSize: 12, fontWeight: 900, transform: open ? "rotate(90deg)" : undefined }}>
                            ›
                          </span>
                          <ProductPhoto productId={group.productId} name={group.productName} photoKey={group.photoKey} photoUpdatedAt={group.photoUpdatedAt} size="sm" />
                          <div>
                            <span style={{ fontSize: 11, fontWeight: 700, color: "#64748b" }}>[{group.erpCode}]</span>{" "}
                            <span style={{ fontWeight: 700, color: "#0f172a" }}>{group.productName}</span>
                          </div>
                        </Link>
                      </td>
                      <td style={{ padding: "10px 14px", textAlign: "right", fontWeight: 800, color: "#991b1b", whiteSpace: "nowrap" }}>
                        - {group.totals.formatted}
                      </td>
                      <td style={{ padding: "10px 14px", textAlign: "right", color: "#334155" }}>{group.records}</td>
                      {showStore ? <td className="loss-group-optional" style={{ padding: "10px 14px", textAlign: "right", color: "#334155" }}>{group.stores}</td> : null}
                      <td className="loss-group-optional" style={{ padding: "10px 14px" }}>
                        <span style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
                          {group.reasons.map((reason) => (
                            <span key={reason} style={{ fontSize: 11, fontWeight: 700, padding: "2px 8px", borderRadius: 4, background: "#fee2e2", color: "#991b1b", whiteSpace: "nowrap" }}>
                              {reason}
                            </span>
                          ))}
                        </span>
                      </td>
                      <td className="loss-group-optional" style={{ padding: "10px 14px", whiteSpace: "nowrap", color: "#334155" }}>{formatDateTime(group.lastRecordedAt)}</td>
                    </tr>
                    {open ? (
                      <tr style={{ background: "#f0fdf4", borderBottom: "1px solid #e2e8f0" }}>
                        <td colSpan={groupColumns} className="loss-group-detail" style={{ padding: "0 14px 14px 46px" }}>
                          <div style={{ fontSize: 11, fontWeight: 700, color: "#475569", margin: "2px 0 8px" }}>
                            {itemLosses.length} {itemLosses.length === 1 ? "LANÇAMENTO" : "LANÇAMENTOS"} DE {group.productName} NO PERÍODO
                          </div>
                          <div style={{ display: "grid", gap: 6 }}>
                            {itemLosses.map((loss) => (
                              <div key={loss.id} style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "6px 14px", background: "#ffffff", border: "1px solid #dcfce7", borderRadius: 8, padding: "8px 12px", fontSize: 13 }}>
                                <span style={{ color: "#334155", whiteSpace: "nowrap", minWidth: 92 }}>{formatDateTime(loss.recordedAt)}</span>
                                {showStore ? <span style={{ fontWeight: 700, color: "#0f172a", whiteSpace: "nowrap" }}>{loss.storeName}</span> : null}
                                <span style={{ fontWeight: 800, color: "#991b1b", whiteSpace: "nowrap", minWidth: 80 }}>- {Number(loss.quantity).toFixed(2)} {loss.unit}</span>
                                <span style={{ fontSize: 11, fontWeight: 700, padding: "2px 8px", borderRadius: 4, background: "#fee2e2", color: "#991b1b", whiteSpace: "nowrap" }}>{loss.reason}</span>
                                {loss.notes ? <span style={{ color: "#64748b", fontSize: 12 }}>{loss.notes}</span> : null}
                                <span style={{ color: "#64748b", fontSize: 12, marginLeft: "auto", whiteSpace: "nowrap" }}>{loss.recordedByName || "Operador"}</span>
                                {canCancel ? <ManagerLossCancel lossId={loss.id} productName={loss.productName} /> : null}
                              </div>
                            ))}
                          </div>
                        </td>
                      </tr>
                    ) : null}
                    </Fragment>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
          {groups && groups.length > 0 ? (
            <div style={{ padding: "12px 14px", borderTop: "1px solid #e2e8f0", fontSize: 12, color: "#64748b" }}>
              {groups.length} {groups.length === 1 ? "item" : "itens"} em {kpis.totalRecords} lançamento(s) no período filtrado.
            </div>
          ) : null}
        </div>
      ) : (
      <div style={{ background: "#ffffff", borderRadius: 12, border: "1px solid #cbd5e1", overflow: "hidden", boxShadow: "0 1px 3px rgba(0,0,0,0.05)" }}>
        <div style={{ overflowX: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13, textAlign: "left" }}>
            <thead>
              <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0" }}>
                <th style={{ padding: "12px 14px", fontWeight: 700, color: "#475569" }}>DATA / HORA</th>
                {showStore ? <th style={{ padding: "12px 14px", fontWeight: 700, color: "#475569" }}>LOJA</th> : null}
                <th style={{ padding: "12px 14px", fontWeight: 700, color: "#475569" }}>PRODUTO</th>
                <th style={{ padding: "12px 14px", fontWeight: 700, color: "#475569", textAlign: "right" }}>QUANTIDADE</th>
                <th style={{ padding: "12px 14px", fontWeight: 700, color: "#475569" }}>MOTIVO</th>
                <th style={{ padding: "12px 14px", fontWeight: 700, color: "#475569" }}>OBSERVAÇÃO</th>
                <th style={{ padding: "12px 14px", fontWeight: 700, color: "#475569" }}>RESPONSÁVEL</th>
                {canCancel ? <th style={{ padding: "12px 14px", fontWeight: 700, color: "#475569" }}>AÇÕES</th> : null}
              </tr>
            </thead>
            <tbody>
              {losses.length === 0 ? (
                <tr>
                  <td colSpan={entryColumns} style={{ padding: 32, textAlign: "center", color: "#64748b" }}>
                    Nenhum registro de perda encontrado para os filtros selecionados.
                  </td>
                </tr>
              ) : (
                losses.map((loss) => (
                  <tr key={loss.id} style={{ borderBottom: "1px solid #f1f5f9" }}>
                    <td style={{ padding: "10px 14px", whiteSpace: "nowrap", color: "#334155" }}>
                      {formatDateTime(loss.recordedAt)}
                    </td>
                    {showStore ? <td style={{ padding: "10px 14px", fontWeight: 700, color: "#0f172a", whiteSpace: "nowrap" }}>{loss.storeName}</td> : null}
                    <td style={{ padding: "10px 14px" }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                        <ProductPhoto productId={loss.productId} name={loss.productName} photoKey={loss.photoKey} photoUpdatedAt={loss.photoUpdatedAt} size="sm" />
                        <div>
                          <span style={{ fontSize: 11, fontWeight: 700, color: "#64748b" }}>[{loss.erpCode}]</span>{" "}
                          <span style={{ fontWeight: 700, color: "#0f172a" }}>{loss.productName}</span>
                        </div>
                      </div>
                    </td>
                    <td style={{ padding: "10px 14px", textAlign: "right", fontWeight: 800, color: "#991b1b", whiteSpace: "nowrap" }}>
                      - {Number(loss.quantity).toFixed(2)} {loss.unit}
                    </td>
                    <td style={{ padding: "10px 14px" }}>
                      <span style={{ fontSize: 11, fontWeight: 700, padding: "2px 8px", borderRadius: 4, background: "#fee2e2", color: "#991b1b", whiteSpace: "nowrap" }}>
                        {loss.reason}
                      </span>
                    </td>
                    <td style={{ padding: "10px 14px", color: "#64748b", fontSize: 12, maxWidth: 200 }}>{loss.notes || "—"}</td>
                    <td style={{ padding: "10px 14px", color: "#334155", whiteSpace: "nowrap" }}>{loss.recordedByName || "Operador"}</td>
                    {canCancel ? (
                      <td style={{ padding: "10px 14px" }}>
                        <ManagerLossCancel lossId={loss.id} productName={loss.productName} />
                      </td>
                    ) : null}
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {(losses.length > 0 || hasMore) && (
          <div style={{ padding: "12px 14px", borderTop: "1px solid #e2e8f0", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <span style={{ fontSize: 12, color: "#64748b" }}>
              Exibindo {losses.length} de {totalMatching} lançamento(s) no período filtrado.
            </span>
            {hasMore && (
              <Link href={loadMoreHref} className="btn btn--secondary" style={{ fontSize: 12, padding: "6px 14px", minHeight: 32, borderRadius: 6, textDecoration: "none" }}>
                Carregar mais
              </Link>
            )}
          </div>
        )}
      </div>
      )}
    </div>
  );
}
