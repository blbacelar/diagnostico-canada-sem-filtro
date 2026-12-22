import { z } from "zod";

import { ApiError, enforceRateLimit, handleApiError, json, requireConsultant, writeAudit } from "../../../../../../lib/api";
import { caseClient } from "../../../../../../lib/cases";
import { sendFinalDiagnosticWithPdf } from "../../../../../../lib/email";
import { getOperationalConfig } from "../../../../../../lib/operational-config.server";
import { generateReportPdf, getReportData } from "../../../../../../lib/report";
import { createFormToken, hashFormToken } from "../../../../../../lib/tokens";

const caseIdSchema = z.string().uuid();

type DeliveryMetadata = {
  deliveryMethod?: unknown;
};

function deliveryMethod(metadata: unknown): "pdf" | "secure_link" {
  if (metadata && typeof metadata === "object" && (metadata as DeliveryMetadata).deliveryMethod === "pdf") {
    return "pdf";
  }

  return "secure_link";
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    await enforceRateLimit(request, "diagnostic_resend_final", 5, 15);
    const { id: rawCaseId } = await params;
    const caseId = caseIdSchema.parse(rawCaseId);
    const { admin, user } = await requireConsultant(request);

    const { data: diagnosticCase, error: caseError } = await admin
      .from("diagnostic_cases")
      .select("id,case_number,status")
      .eq("id", caseId)
      .is("archived_at", null)
      .maybeSingle();
    if (caseError) throw caseError;
    if (!diagnosticCase) throw new ApiError(404, "Simulador não encontrado.", "CASE_NOT_FOUND");
    if (diagnosticCase.status !== "sent") {
      throw new ApiError(409, "O reenvio só está disponível para um simulador já enviado.", "CASE_NOT_DELIVERED");
    }

    const [{ data: priorDelivery, error: deliveryReadError }, { data: review, error: reviewError }, target, config] = await Promise.all([
      admin
        .from("diagnostic_email_deliveries")
        .select("id,subject,body_snapshot,metadata")
        .eq("case_id", caseId)
        .eq("delivery_type", "final_diagnostic")
        .eq("status", "sent")
        .order("sent_at", { ascending: false })
        .limit(1)
        .maybeSingle(),
      admin
        .from("diagnostic_reviews")
        .select("id")
        .eq("case_id", caseId)
        .eq("status", "approved")
        .order("version", { ascending: false })
        .limit(1)
        .maybeSingle(),
      caseClient(admin, caseId),
      getOperationalConfig(admin),
    ]);
    if (deliveryReadError) throw deliveryReadError;
    if (reviewError) throw reviewError;
    if (!priorDelivery) {
      throw new ApiError(409, "Não foi possível localizar o envio anterior deste simulador.", "DELIVERY_NOT_FOUND");
    }
    if (!review) throw new ApiError(409, "O simulador não possui um parecer aprovado para reenviar.", "APPROVAL_REQUIRED");

    const reportToken = createFormToken();
    const expiresAt = new Date(Date.now() + config.reportLinkDays * 24 * 60 * 60 * 1000).toISOString();
    const { error: tokenError } = await admin.from("diagnostic_report_tokens").insert({
      case_id: caseId,
      review_id: review.id,
      token_hash: hashFormToken(reportToken),
      expires_at: expiresAt,
    });
    if (tokenError) throw tokenError;

    const method = deliveryMethod(priorDelivery.metadata);
    const reportUrl = `${process.env.APP_URL ?? "http://localhost:3000"}/relatorio/${encodeURIComponent(reportToken)}`;
    const sentAt = new Date().toISOString();
    let deliveryId: string | null = null;
    let providerAccepted = false;

    try {
      const { data: pendingDelivery, error: pendingDeliveryError } = await admin
        .from("diagnostic_email_deliveries")
        .insert({
          case_id: caseId,
          delivery_type: "final_diagnostic",
          recipient: target.client.email_normalized,
          subject: priorDelivery.subject,
          body_snapshot: priorDelivery.body_snapshot,
          status: "sending",
          provider_id: null,
          error_code: null,
          sent_at: null,
          sent_by: user.id,
          metadata: {
            resent: true,
            resentFromDeliveryId: priorDelivery.id,
            deliveryMethod: method,
            reportLinkDays: config.reportLinkDays,
          },
        })
        .select("id")
        .single();
      if (pendingDeliveryError) throw pendingDeliveryError;
      deliveryId = pendingDelivery.id;

      const pdf = method === "pdf"
        ? await generateReportPdf(await getReportData(admin, caseId))
        : undefined;
      const emailResult = await sendFinalDiagnosticWithPdf({
        to: target.client.email_normalized,
        subject: priorDelivery.subject,
        body: priorDelivery.body_snapshot,
        reportUrl,
        pdf,
        caseNumber: target.case.case_number,
      });
      if (emailResult.error) throw emailResult.error;
      providerAccepted = true;

      const { data: delivery, error: deliveryError } = await admin
        .from("diagnostic_email_deliveries")
        .update({
          status: "sent",
          provider_id: emailResult.data?.id ?? null,
          error_code: null,
          sent_at: sentAt,
        })
        .eq("id", deliveryId)
        .select("id,status,provider_id,sent_at")
        .single();
      if (deliveryError) throw deliveryError;

      await writeAudit(admin, {
        caseId,
        actorUserId: user.id,
        actorType: "consultant",
        action: "diagnostic.delivery_resent",
        metadata: {
          deliveryId: delivery.id,
          resentFromDeliveryId: priorDelivery.id,
          deliveryMethod: method,
          reportLinkDays: config.reportLinkDays,
        },
      });

      return json({ delivery });
    } catch (error) {
      if (providerAccepted) {
        // The provider accepted the message. The new report token must remain
        // valid even if a later audit/log write had a transient failure.
        console.error("final_delivery_resend_log_failed", { caseId, deliveryId });
        return json({
          delivery: { id: deliveryId, status: "sent", sent_at: sentAt },
          warning: "O e-mail foi aceito para envio, mas o histórico precisa de reconciliação.",
        }, { status: 202 });
      }
      if (deliveryId) {
        await admin
          .from("diagnostic_email_deliveries")
          .update({ status: "failed", error_code: error instanceof Error ? error.name : "DELIVERY_EXCEPTION" })
          .eq("id", deliveryId);
      }
      await admin
        .from("diagnostic_report_tokens")
        .update({ revoked_at: new Date().toISOString() })
        .eq("case_id", caseId)
        .eq("token_hash", hashFormToken(reportToken))
        .is("revoked_at", null);
      throw error;
    }
  } catch (error) {
    return handleApiError(error);
  }
}
