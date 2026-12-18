import { currentPrincipal } from "@/modules/identity/session";
import { assertPermission } from "@/modules/identity/domain";
import {
  finalizeConferenceAction,
  saveConferenceDraftAction,
  saveConferenceInputDraftAction,
} from "@/modules/purchasing/conferences/actions";

export async function POST(request: Request) {
  // Cabeçalho exigido também em requisições multipart; formulários externos
  // não conseguem enviá-lo sem uma preflight CORS autorizada.
  if (request.headers.get("x-conference-request") !== "1" ||
      request.headers.get("sec-fetch-site") === "cross-site") {
    return Response.json({ status: "error", message: "Origem inválida." }, { status: 403 });
  }
  const principal = await currentPrincipal();
  if (!principal) {
    return Response.json({ status: "error", message: "Sessão expirada. Entre novamente para recuperar a conferência." }, { status: 401 });
  }
  try {
    assertPermission(principal, "loja:conferencia", "Sem permissão para conferência.");
    const operation = new URL(request.url).searchParams.get("operation");
    if (operation === "input") {
      const result = await saveConferenceInputDraftAction(await request.json());
      return Response.json(result);
    }
    if (operation === "save" || operation === "finalize") {
      const formData = await request.formData();
      const result = operation === "save"
        ? await saveConferenceDraftAction({}, formData)
        : await finalizeConferenceAction({}, formData);
      return Response.json(result, { status: result.status === "success" ? 200 : 409 });
    }
    return Response.json({ status: "error", message: "Operação inválida." }, { status: 400 });
  } catch {
    return Response.json({ status: "error", message: "Não foi possível registrar a conferência. Verifique a sessão e tente novamente." }, { status: 400 });
  }
}
