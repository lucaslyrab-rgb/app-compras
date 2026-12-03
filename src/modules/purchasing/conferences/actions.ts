"use server";

import { revalidatePath } from "next/cache";
import { requirePrincipal } from "@/modules/identity/session";
import { assertPermission, AuthorizationError } from "@/modules/identity/domain";
import { parseWeightInput, ConferenceValidationError, type ConferenceHeader, type ConferenceItem } from "./domain";
import {
  saveConferenceDraft,
  finalizeConference,
  reconcileConferenceWithCurrentOrder,
  cancelConferenceWithoutReplacementOrder,
  addOutsideOrderItem,
  removeOutsideOrderItem,
  recordConferenceInputDraft,
} from "./repository";

export async function saveConferenceInputDraftAction(input: {
  conferenceId: string;
  productId: string;
  expectedVersion: number;
  rawWeight: string;
  isUnreceived: boolean;
}): Promise<{ savedAt: string }> {
  const principal = await requirePrincipal();
  assertPermission(principal, "loja:conferencia", "Você não tem permissão para conferência de entrega.");
  if (!principal.storeId) throw new AuthorizationError("Operação permitida apenas para a sua loja vinculada.");
  if (!Number.isInteger(input.expectedVersion) || input.expectedVersion < 1 ||
      typeof input.rawWeight !== "string" || input.rawWeight.length > 40 ||
      typeof input.isUnreceived !== "boolean") {
    throw new ConferenceValidationError("Rascunho de pesagem inválido.");
  }
  const savedAt = await recordConferenceInputDraft({
    ...input,
    storeId: principal.storeId,
    userId: principal.userId,
  });
  return { savedAt };
}

export type ConferenceActionState = {
  status?: "success" | "error";
  message?: string;
  progress?: { total: number; verified: number; pending: number; percent: number };
  version?: number;
};

export type ConferenceReconcileState = {
  status?: "success" | "error";
  message?: string;
  header?: ConferenceHeader;
  items?: ConferenceItem[];
};

function parseExpectedVersion(formData: FormData): number {
  const raw = String(formData.get("version") ?? "");
  const version = Number(raw);
  if (!Number.isInteger(version) || version < 1) {
    throw new ConferenceValidationError("Versão da conferência não informada ou inválida.");
  }
  return version;
}

export async function saveConferenceDraftAction(
  _prevState: ConferenceActionState,
  formData: FormData
): Promise<ConferenceActionState> {
  try {
    const principal = await requirePrincipal();
    assertPermission(principal, "loja:conferencia", "Você não tem permissão para conferência de entrega.");

    const storeId = String(formData.get("storeId") ?? "");
    const conferenceId = String(formData.get("conferenceId") ?? "");
    const rawItems = String(formData.get("items") ?? "");

    if (!principal.storeId || principal.storeId !== storeId) {
      throw new AuthorizationError("Operação permitida apenas para a sua loja vinculada.");
    }

    if (!conferenceId) {
      throw new ConferenceValidationError("Identificador de conferência não informado.");
    }

    const expectedVersion = parseExpectedVersion(formData);

    let parsedItemsList: Array<{ productId: string; receivedWeightKg: number | null; isUnreceived: boolean }> = [];
    try {
      const parsed = JSON.parse(rawItems);
      if (!Array.isArray(parsed)) throw new Error();
      parsedItemsList = parsed.map((it) => ({
        productId: String(it.productId),
        receivedWeightKg: parseWeightInput(it.receivedWeightKg),
        isUnreceived: Boolean(it.isUnreceived),
      }));
    } catch {
      throw new ConferenceValidationError("Dados de itens da conferência inválidos.");
    }

    const progress = await saveConferenceDraft({
      conferenceId,
      storeId,
      userId: principal.userId,
      expectedVersion,
      items: parsedItemsList,
    });

    revalidatePath("/conferencia");
    return {
      status: "success",
      message: "Conferência salva parcialmente com sucesso.",
      progress,
      version: progress.version,
    };
  } catch (error) {
    return {
      status: "error",
      message: error instanceof Error ? error.message : "Erro ao salvar conferência.",
    };
  }
}

export async function finalizeConferenceAction(
  _prevState: ConferenceActionState,
  formData: FormData
): Promise<ConferenceActionState> {
  try {
    const principal = await requirePrincipal();
    assertPermission(principal, "loja:conferencia", "Você não tem permissão para conferência de entrega.");

    const storeId = String(formData.get("storeId") ?? "");
    const conferenceId = String(formData.get("conferenceId") ?? "");
    const rawItems = String(formData.get("items") ?? "");

    if (!principal.storeId || principal.storeId !== storeId) {
      throw new AuthorizationError("Operação permitida apenas para a sua loja vinculada.");
    }

    if (!conferenceId) {
      throw new ConferenceValidationError("Identificador de conferência não informado.");
    }

    const expectedVersion = parseExpectedVersion(formData);

    let parsedItemsList: Array<{ productId: string; receivedWeightKg: number | null; isUnreceived: boolean }> = [];
    try {
      const parsed = JSON.parse(rawItems);
      if (!Array.isArray(parsed)) throw new Error();
      parsedItemsList = parsed.map((it) => ({
        productId: String(it.productId),
        receivedWeightKg: parseWeightInput(it.receivedWeightKg),
        isUnreceived: Boolean(it.isUnreceived),
      }));
    } catch {
      throw new ConferenceValidationError("Dados de itens da conferência inválidos.");
    }

    await finalizeConference({
      conferenceId,
      storeId,
      userId: principal.userId,
      expectedVersion,
      items: parsedItemsList,
    });

    revalidatePath("/conferencia");
    return {
      status: "success",
      message: "Conferência finalizada com sucesso! Todos os produtos foram verificados.",
    };
  } catch (error) {
    return {
      status: "error",
      message: error instanceof Error ? error.message : "Erro ao finalizar conferência.",
    };
  }
}

export async function reconcileConferenceAction(
  _prevState: ConferenceReconcileState,
  formData: FormData
): Promise<ConferenceReconcileState> {
  try {
    const principal = await requirePrincipal();
    assertPermission(principal, "loja:conferencia", "Você não tem permissão para conferência de entrega.");

    const storeId = String(formData.get("storeId") ?? "");
    const conferenceId = String(formData.get("conferenceId") ?? "");

    if (!principal.storeId || principal.storeId !== storeId) {
      throw new AuthorizationError("Operação permitida apenas para a sua loja vinculada.");
    }

    if (!conferenceId) {
      throw new ConferenceValidationError("Identificador de conferência não informado.");
    }

    const result = await reconcileConferenceWithCurrentOrder({
      conferenceId,
      storeId,
      userId: principal.userId,
    });

    if (!result) {
      throw new ConferenceValidationError("Não foi possível recarregar a conferência após a reconciliação.");
    }

    revalidatePath("/conferencia");
    return {
      status: "success",
      message: "Conferência sincronizada com o pedido vigente. Pesagens já registradas foram preservadas.",
      header: result.header,
      items: result.items,
    };
  } catch (error) {
    return {
      status: "error",
      message: error instanceof Error ? error.message : "Erro ao sincronizar a conferência com o pedido vigente.",
    };
  }
}

export async function cancelConferenceAction(
  _prevState: ConferenceReconcileState,
  formData: FormData
): Promise<ConferenceReconcileState> {
  try {
    const principal = await requirePrincipal();
    assertPermission(principal, "loja:conferencia", "Você não tem permissão para conferência de entrega.");

    const storeId = String(formData.get("storeId") ?? "");
    const conferenceId = String(formData.get("conferenceId") ?? "");

    if (!principal.storeId || principal.storeId !== storeId) {
      throw new AuthorizationError("Operação permitida apenas para a sua loja vinculada.");
    }

    if (!conferenceId) {
      throw new ConferenceValidationError("Identificador de conferência não informado.");
    }

    const result = await cancelConferenceWithoutReplacementOrder({
      conferenceId,
      storeId,
      userId: principal.userId,
    });

    if (!result) {
      throw new ConferenceValidationError("Não foi possível recarregar a conferência após o cancelamento.");
    }

    revalidatePath("/conferencia");
    return {
      status: "success",
      message: "Conferência cancelada: o pedido desta loja foi cancelado sem revisão substituta para este ciclo.",
      header: result.header,
      items: result.items,
    };
  } catch (error) {
    return {
      status: "error",
      message: error instanceof Error ? error.message : "Erro ao cancelar a conferência.",
    };
  }
}

export type OutsideOrderItemState = {
  status?: "success" | "error";
  message?: string;
  /** Item adicionado (somente na inclusão). */
  item?: ConferenceItem;
  /** Produto retirado (somente na retirada). */
  removedProductId?: string;
  version?: number;
};

function assertStoreConferenceAccess(principal: Awaited<ReturnType<typeof requirePrincipal>>, storeId: string) {
  assertPermission(principal, "loja:conferencia", "Você não tem permissão para conferência de entrega.");
  if (!principal.storeId || principal.storeId !== storeId) {
    throw new AuthorizationError("Operação permitida apenas para a sua loja vinculada.");
  }
}

/** Lança na conferência um item recebido que não constava no pedido da loja. */
export async function addOutsideOrderItemAction(
  _prevState: OutsideOrderItemState,
  formData: FormData
): Promise<OutsideOrderItemState> {
  try {
    const principal = await requirePrincipal();
    const storeId = String(formData.get("storeId") ?? "");
    assertStoreConferenceAccess(principal, storeId);

    const conferenceId = String(formData.get("conferenceId") ?? "");
    const productId = String(formData.get("productId") ?? "");
    if (!conferenceId) throw new ConferenceValidationError("Identificador de conferência não informado.");
    if (!productId) throw new ConferenceValidationError("Selecione o produto recebido fora do pedido.");

    const weight = parseWeightInput(String(formData.get("receivedWeightKg") ?? ""));
    if (weight === null || weight <= 0) {
      throw new ConferenceValidationError("Informe o peso recebido (maior que zero) do item fora do pedido.");
    }

    const result = await addOutsideOrderItem({
      conferenceId,
      storeId,
      userId: principal.userId,
      expectedVersion: parseExpectedVersion(formData),
      productId,
      receivedWeightKg: weight,
    });

    revalidatePath("/conferencia");
    revalidatePath("/fechamento");
    return {
      status: "success",
      message: `${result.item.productName} lançado como recebido fora do pedido (${weight.toFixed(2)} KG).`,
      item: result.item,
      version: result.version,
    };
  } catch (error) {
    return { status: "error", message: error instanceof Error ? error.message : "Erro ao lançar item fora do pedido." };
  }
}

/** Retira um item lançado fora do pedido por engano (fica no histórico). */
export async function removeOutsideOrderItemAction(
  _prevState: OutsideOrderItemState,
  formData: FormData
): Promise<OutsideOrderItemState> {
  try {
    const principal = await requirePrincipal();
    const storeId = String(formData.get("storeId") ?? "");
    assertStoreConferenceAccess(principal, storeId);

    const conferenceId = String(formData.get("conferenceId") ?? "");
    const productId = String(formData.get("productId") ?? "");
    if (!conferenceId || !productId) throw new ConferenceValidationError("Item da conferência não informado.");

    const result = await removeOutsideOrderItem({
      conferenceId,
      storeId,
      userId: principal.userId,
      expectedVersion: parseExpectedVersion(formData),
      productId,
    });

    revalidatePath("/conferencia");
    revalidatePath("/fechamento");
    return { status: "success", message: "Item fora do pedido retirado da conferência.", removedProductId: productId, version: result.version };
  } catch (error) {
    return { status: "error", message: error instanceof Error ? error.message : "Erro ao retirar item." };
  }
}
