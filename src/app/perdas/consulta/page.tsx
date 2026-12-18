import Link from "next/link";
import { redirect } from "next/navigation";
import { StoreNavigation } from "@/components/store-navigation";
import { requirePrincipal } from "@/modules/identity/session";
import { hasPermission } from "@/modules/identity/domain";
import { getStoreName } from "@/modules/ordering/repository";
import { loadLossDashboardData, parseOpenItem } from "@/modules/purchasing/losses/dashboard-data";
import { DEFAULT_LOSS_PAGE_SIZE, LossDashboardWorkspace, parseLossView } from "@/modules/purchasing/losses/loss-dashboard-workspace";

export const dynamic = "force-dynamic";

/** Consulta de perdas da própria loja: sempre filtrada pela loja do usuário. */
export default async function StoreLossQueryPage({
  searchParams,
}: {
  searchParams: Promise<{ startDate?: string; endDate?: string; search?: string; limit?: string; ver?: string; item?: string }>;
}) {
  const principal = await requirePrincipal();
  if (!hasPermission(principal, "loja:perdas") || !principal.storeId) redirect("/sem-acesso");

  const params = await searchParams;
  const storeName = await getStoreName(principal.storeId);
  const filters = {
    storeId: principal.storeId,
    startDate: params.startDate || undefined,
    endDate: params.endDate || undefined,
    search: params.search || undefined,
  };
  const pageSize = Number(params.limit) > 0 ? Number(params.limit) : DEFAULT_LOSS_PAGE_SIZE;
  // A loja abre nas perdas agrupadas por item; a chave mostra cada lançamento.
  const view = parseLossView(params.ver, "itens");
  const openItem = parseOpenItem(params.item);
  const { kpis, totalMatching, losses, groups, itemLosses } = await loadLossDashboardData(filters, view, pageSize, openItem);

  return (
    <div style={{ minHeight: "100vh", background: "#f8fafc", paddingBottom: 60 }}>
      <StoreNavigation storeName={storeName} />
      <div style={{ maxWidth: 1200, margin: "0 auto", padding: "12px 16px 0" }}>
        <Link href="/perdas" className="btn btn--secondary" style={{ fontSize: 12, padding: "6px 12px", minHeight: 32, borderRadius: 6, textDecoration: "none", display: "inline-flex", alignItems: "center" }}>
          ← Lançar perdas
        </Link>
      </div>
      <LossDashboardWorkspace
        basePath="/perdas/consulta"
        stores={[]}
        losses={losses}
        kpis={kpis}
        totalMatching={totalMatching}
        pageSize={pageSize}
        // O filtro de loja não vai para a URL: a loja é sempre a do usuário.
        filters={{ startDate: filters.startDate, endDate: filters.endDate, search: filters.search }}
        view={view}
        defaultView="itens"
        groups={groups}
        openItem={openItem}
        itemLosses={itemLosses}
        storeScope={{ storeName }}
      />
    </div>
  );
}
