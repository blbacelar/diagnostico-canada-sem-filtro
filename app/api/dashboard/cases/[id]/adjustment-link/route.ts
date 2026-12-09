import { z } from "zod";
import { ApiError, handleApiError, json, requireConsultant } from "../../../../../../lib/api";
import { getCentralClientById } from "../../../../../../lib/central-client";
import { sendClientAdjustmentEmail } from "../../../../../../lib/email";
import { getOperationalConfig } from "../../../../../../lib/operational-config.server";
import { createFormToken, hashFormToken } from "../../../../../../lib/tokens";

const caseIdSchema = z.string().uuid();
const subject = "Atualize seu Simulador — Canadá Sem Filtro";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id: rawCaseId } = await params;
    const caseId = caseIdSchema.parse(rawCaseId);
    const { admin, user } = await requireConsultant(request);
    const { data: diagnosticCase, error: caseError } = await admin
      .from("diagnostic_cases")
      .select("id,case_number,status,client_id,source_metadata")
      .eq("id", caseId)
      .is("archived_at", null)
      .maybeSingle();
    if (caseError) throw caseError;
    if (!diagnosticCase) throw new ApiError(404, "Simulador não encontrado.", "CASE_NOT_FOUND");

    const metadata = diagnosticCase.source_metadata && typeof diagnosticCase.source_metadata === "object"
      ? diagnosticCase.source_metadata as Record<string, unknown>
      : {};
    if (diagnosticCase.status !== "client_draft" || metadata.source !== "client_adjustment") {
      throw new ApiError(409, "Este simulador não está aguardando ajustes do cliente.", "CASE_NOT_ADJUSTMENT_DRAFT");
    }

    const client = await getCentralClientById(admin, diagnosticCase.client_id);
    if (!client?.email) throw new ApiError(409, "Não foi possível localizar o e-mail deste cliente.", "CLIENT_EMAIL_UNAVAILABLE");

    const config = await getOperationalConfig(admin);
    const token = createFormToken();
    const now = new Date().toISOString();
    const expiresAt = new Date(Date.now() + config.formLinkDays * 24 * 60 * 60 * 1000).toISOString();
    const { error: revokeError } = await admin
      .from("diagnostic_access_tokens")
      .update({ revoked_at: now })
      .eq("case_id", caseId)
      .is("revoked_at", null);
    if (revokeError) throw revokeError;
    const { error: tokenError } = await admin.from("diagnostic_access_tokens").insert({
      case_id: caseId,
      token_hash: hashFormToken(token),
      expires_at: expiresAt,
    });
    if (tokenError) throw tokenError;

    const emailResult = await sendClientAdjustmentEmail({
      to: client.email,
      fullName: client.name,
      caseNumber: diagnosticCase.case_number,
      token,
    });
    const emailError = emailResult.error;
    const { error: deliveryError } = await admin.from("diagnostic_email_deliveries").insert({
      case_id: caseId,
      delivery_type: "client_adjustment_link",
      recipient: client.email,
      subject,
      body_snapshot: "Link de ajustes do simulador reenviado ao cliente.",
      status: emailError ? "failed" : "sent",
      provider_id: emailResult.data?.id ?? null,
      error_code: emailError?.name ?? null,
      sent_at: emailError ? null : new Date().toISOString(),
      sent_by: user.id,
      metadata: { resent: true, formLinkDays: config.formLinkDays },
    });
    if (deliveryError) throw deliveryError;

    return json({ emailSent: !emailError });
  } catch (error) {
    return handleApiError(error);
  }
}
