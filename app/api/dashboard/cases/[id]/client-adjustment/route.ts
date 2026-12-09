import { z } from "zod";
import { ApiError, handleApiError, hasDatabaseErrorCode, json, requireConsultant } from "../../../../../../lib/api";
import { newCaseNumber } from "../../../../../../lib/cases";
import { getCentralClientById } from "../../../../../../lib/central-client";
import { sendClientAdjustmentEmail } from "../../../../../../lib/email";
import { getOperationalConfig } from "../../../../../../lib/operational-config.server";
import { createFormToken, hashFormToken } from "../../../../../../lib/tokens";

const caseIdSchema = z.string().uuid();
const subject = "Atualize seu Simulador — Canadá Sem Filtro";

type CreatedCase = { id: string; case_number: string };

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id: rawCaseId } = await params;
    const sourceCaseId = caseIdSchema.parse(rawCaseId);
    const { admin, user } = await requireConsultant(request);
    const { data: sourceCase, error: sourceError } = await admin
      .from("diagnostic_cases")
      .select("id,client_id")
      .eq("id", sourceCaseId)
      .is("archived_at", null)
      .maybeSingle();
    if (sourceError) throw sourceError;
    if (!sourceCase) throw new ApiError(404, "Simulador não encontrado.", "CASE_NOT_FOUND");

    const client = await getCentralClientById(admin, sourceCase.client_id);
    if (!client?.email) throw new ApiError(409, "Não foi possível localizar o e-mail deste cliente.", "CLIENT_EMAIL_UNAVAILABLE");

    const config = await getOperationalConfig(admin);
    const token = createFormToken();
    const expiresAt = new Date(Date.now() + config.formLinkDays * 24 * 60 * 60 * 1000).toISOString();
    const { data, error } = await admin.rpc("create_diagnostic_client_adjustment", {
      p_source_case_id: sourceCaseId,
      p_consultant_id: user.id,
      p_case_number: newCaseNumber(),
      p_token_hash: hashFormToken(token),
      p_token_expires_at: expiresAt,
    });

    if (error) {
      if (hasDatabaseErrorCode(error, "23505")) {
        throw new ApiError(409, "Já existe um simulador em andamento para este cliente.", "ACTIVE_DIAGNOSTIC_EXISTS");
      }
      if (hasDatabaseErrorCode(error, "P0001")) {
        throw new ApiError(409, "Este simulador não pode mais receber ajustes do cliente.", "CASE_NOT_ADJUSTABLE");
      }
      if (hasDatabaseErrorCode(error, "P0002")) {
        throw new ApiError(409, error.message, "SOURCE_ANSWERS_UNAVAILABLE");
      }
      throw error;
    }

    const created = (data as CreatedCase[] | null)?.[0];
    if (!created) throw new ApiError(500, "Não foi possível preparar o link de ajustes.", "ADJUSTMENT_NOT_CREATED");

    const emailResult = await sendClientAdjustmentEmail({
      to: client.email,
      fullName: client.name,
      caseNumber: created.case_number,
      token,
    });
    const emailError = emailResult.error;
    const { error: deliveryError } = await admin.from("diagnostic_email_deliveries").insert({
      case_id: created.id,
      delivery_type: "client_adjustment_link",
      recipient: client.email,
      subject,
      body_snapshot: "Link de ajustes do simulador enviado ao cliente.",
      status: emailError ? "failed" : "sent",
      provider_id: emailResult.data?.id ?? null,
      error_code: emailError?.name ?? null,
      sent_at: emailError ? null : new Date().toISOString(),
      sent_by: user.id,
      metadata: { sourceCaseId, formLinkDays: config.formLinkDays },
    });
    if (deliveryError) throw deliveryError;

    return json({
      caseId: created.id,
      caseNumber: created.case_number,
      emailSent: !emailError,
    }, { status: 201 });
  } catch (error) {
    return handleApiError(error);
  }
}
