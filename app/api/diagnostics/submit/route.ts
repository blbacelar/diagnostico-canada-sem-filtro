import { waitUntil } from "@vercel/functions";
import { submitPayloadSchema } from "../../../../lib/schemas";
import {
  ApiError,
  enforceRateLimit,
  getIdempotencyKey,
  handleApiError,
  hasDatabaseErrorCode,
  json,
  parseJson,
  requireFormCase,
  writeAudit,
} from "../../../../lib/api";
import { diagnosticSections, missingRequiredQuestions, normalizeDiagnosticAnswers } from "../../../../lib/questions";
import { processAssessment } from "../../../../lib/cases";
import { sendSubmissionConfirmation } from "../../../../lib/email";
import { getOperationalConfig } from "../../../../lib/operational-config.server";
import { diagnosticSubmissionAnswersSchema } from "../../../../lib/diagnostic-validation";
import { notifyDashboardUsersOfSubmission } from "../../../../lib/dashboard-notifications";
import { getCentralClientById, upsertCentralClient } from "../../../../lib/central-client";
import { formatDeliveryDeadline, getDeliveryReleaseAt } from "../../../../lib/delivery-window";
import { simulatorSalesConfig } from "../../../../lib/simulator-sales";
import { isMentorshipClient } from "../../../../lib/purchase-window";
import type { SubmissionDeliveryRule } from "../../../../lib/submission-confirmation";

const expectedTime = simulatorSalesConfig.reviewEstimate;

function submissionResponse(caseNumber: string, submittedAt: string, deliveryRule: SubmissionDeliveryRule) {
  const isMentorship = deliveryRule === "mentorship_consultation";
  const expectedDeliveryAt = isMentorship ? null : getDeliveryReleaseAt(submittedAt);
  return {
    caseNumber,
    submittedAt,
    expectedTime: isMentorship ? "após a marcação da consulta one-on-one" : expectedTime,
    expectedDeliveryAt,
    submittedDate: formatDeliveryDeadline(submittedAt),
    expectedDeliveryDate: formatDeliveryDeadline(expectedDeliveryAt),
    deliveryRule,
  };
}

export async function POST(request: Request) {
  try {
    await enforceRateLimit(request, "diagnostic_submit", 5, 60);
    const payload = await parseJson(request, submitPayloadSchema, 20_000);
    const { admin, caseRow } = await requireFormCase(request);
    const operationalConfig = await getOperationalConfig(admin);
    const idempotencyKey = getIdempotencyKey(request, payload.idempotencyKey);
    // Mentoria is determined from the approved purchase, never from a value
    // supplied by the browser. The same rule controls the confirmation screen
    // and email so the client receives a consistent expectation.
    const deliveryRule: SubmissionDeliveryRule = await isMentorshipClient(admin, caseRow.client_id)
      ? "mentorship_consultation"
      : "standard";

    const { data: existing } = await admin
      .from("diagnostic_submissions")
      .select("id,submitted_at")
      .eq("case_id", caseRow.id)
      .eq("idempotency_key", idempotencyKey)
      .maybeSingle();
    if (existing) return json(submissionResponse(caseRow.case_number, existing.submitted_at, deliveryRule));
    if (caseRow.status !== "client_draft") throw new ApiError(409, "Este simulador já foi enviado.", "ALREADY_SUBMITTED");

    const { data: rows, error } = await admin.from("diagnostic_answers").select("question_key,answer").eq("case_id", caseRow.id);
    if (error) throw error;
    const answers = normalizeDiagnosticAnswers(
      Object.fromEntries((rows ?? []).map((row) => [row.question_key, row.answer])),
    );
    const missing = diagnosticSections.flatMap((section) => missingRequiredQuestions(section, answers));
    if (missing.length) throw new ApiError(422, `Existem ${missing.length} respostas obrigatórias pendentes.`, "INCOMPLETE_FORM");
    diagnosticSubmissionAnswersSchema.parse(answers);

    const now = new Date().toISOString();
    const sourceMetadata = caseRow.source_metadata && typeof caseRow.source_metadata === "object" ? caseRow.source_metadata as Record<string, unknown> : {};
    const isConsultantManaged = sourceMetadata.source === "consultant_reassessment" || sourceMetadata.consultant_managed === true;
    const consultantId = isConsultantManaged && typeof sourceMetadata.created_by_consultant_id === "string"
      ? sourceMetadata.created_by_consultant_id
      : (isConsultantManaged ? "consultant" : null);
    const submissionActor = isConsultantManaged ? "consultant" : "client";

    // O simulador e o CRM compartilham o mesmo cadastro. O upsert acontece
    // antes da submissão imutável e mantém o e-mail como identidade única.
    const existingClient = await getCentralClientById(admin, caseRow.client_id);
    if (!existingClient) throw new ApiError(404, "Cliente não encontrado.", "CLIENT_NOT_FOUND");
    const client = await upsertCentralClient(admin, {
      name: existingClient.name,
      email: existingClient.email,
      statusJourney: "diagnostico_enviado",
      source: "diagnostic",
    });

    const { error: disclaimerConsentError } = await admin.from("diagnostic_consents").insert({
      case_id: caseRow.id,
      consent_type: "legal_disclaimer_acknowledgment",
      policy_version: payload.policyVersion,
      granted: payload.legalDisclaimerAccepted,
      source: isConsultantManaged ? "consultant_reassessment" : "form_submission",
    });
    if (disclaimerConsentError) throw disclaimerConsentError;

    const { data: submission, error: submissionError } = await admin
      .from("diagnostic_submissions")
      .insert({
        case_id: caseRow.id,
        answers_snapshot: answers,
        schema_version: 1,
        consent_snapshot: {
          granted: true,
          policyVersion: payload.policyVersion,
          submittedAt: now,
          submittedBy: submissionActor,
          legalDisclaimerAccepted: payload.legalDisclaimerAccepted,
          legalDisclaimerAcceptedAt: now,
        },
        idempotency_key: idempotencyKey,
        submitted_at: now,
      })
      .select("id")
      .single();

    if (submissionError) {
      if (!hasDatabaseErrorCode(submissionError, "23505")) throw submissionError;
      const { data: conflictingSubmission, error: conflictReadError } = await admin
        .from("diagnostic_submissions")
        .select("idempotency_key,submitted_at")
        .eq("case_id", caseRow.id)
        .order("submitted_at", { ascending: true })
        .limit(1)
        .maybeSingle();
      if (conflictReadError) throw conflictReadError;
      if (conflictingSubmission?.idempotency_key === idempotencyKey) {
        return json(submissionResponse(caseRow.case_number, conflictingSubmission.submitted_at, deliveryRule));
      }
      throw new ApiError(409, "Este simulador já foi enviado.", "ALREADY_SUBMITTED");
    }

    const { data: previous } = await admin
      .from("diagnostic_ai_assessments")
      .select("version")
      .eq("case_id", caseRow.id)
      .order("version", { ascending: false })
      .limit(1)
      .maybeSingle();
    const { data: assessment, error: assessmentError } = await admin
      .from("diagnostic_ai_assessments")
      .insert({
        case_id: caseRow.id,
        submission_id: submission.id,
        version: (previous?.version ?? 0) + 1,
        status: "processing",
        methodology_version: operationalConfig.methodologyVersion,
        prompt_version: operationalConfig.promptVersion,
        model: operationalConfig.model,
        structured_result: {},
      })
      .select("id")
      .single();
    if (assessmentError) throw assessmentError;

    await admin.from("diagnostic_cases").update({ status: "ai_processing", submitted_at: now, objective: String(answers.main_objective ?? "").trim() || null }).eq("id", caseRow.id);
    await admin.from("diagnostic_access_tokens").update({ revoked_at: now }).eq("case_id", caseRow.id).is("revoked_at", null);
    await admin.from("diagnostic_status_history").insert([
      { case_id: caseRow.id, from_status: "client_draft", to_status: "submitted", actor_type: submissionActor, actor_user_id: consultantId, note: isConsultantManaged ? "Snapshot imutável criado pela consultoria após atualização das informações." : "Snapshot imutável criado." },
      { case_id: caseRow.id, from_status: "submitted", to_status: "ai_processing", actor_type: "system", note: "Análise estruturada iniciada." },
    ]);

    if (client && submissionActor !== "consultant") {
      const expectedDeliveryAt = deliveryRule === "mentorship_consultation" ? null : getDeliveryReleaseAt(now);
      waitUntil(sendSubmissionConfirmation({
        to: client.email,
        fullName: client.name,
        caseNumber: caseRow.case_number,
        submittedAt: now,
        expectedDeliveryAt,
        deliveryRule,
      }).then(async (result) => {
        await admin.from("diagnostic_email_deliveries").insert({
          case_id: caseRow.id,
          delivery_type: "submission_confirmation",
          recipient: client.email,
          subject: `Recebemos o simulador ${caseRow.case_number}`,
          status: result.error ? "failed" : "sent",
          provider_id: result.data?.id ?? null,
          error_code: result.error?.name ?? null,
          sent_at: result.error ? null : new Date().toISOString(),
        });
      }));
    }

    if (submissionActor !== "consultant") {
      waitUntil(notifyDashboardUsersOfSubmission(admin, {
        caseId: caseRow.id,
        caseNumber: caseRow.case_number,
        clientName: client?.name ?? "Cliente",
      }).catch((notificationError) => {
        console.error("dashboard_submission_notification_failed", {
          caseId: caseRow.id,
          error: notificationError instanceof Error ? notificationError.name : "UNKNOWN_ERROR",
        });
      }));
    }

    waitUntil(processAssessment(caseRow.id, submission.id, assessment.id));
    await writeAudit(admin, {
      caseId: caseRow.id,
      actorUserId: consultantId,
      actorType: submissionActor,
      action: "diagnostic.submitted",
      metadata: { submissionId: submission.id, schemaVersion: 1, legalDisclaimerAccepted: payload.legalDisclaimerAccepted },
    });
    const response = json(submissionResponse(caseRow.case_number, now, deliveryRule), { status: 202 });
    response.headers.append("Set-Cookie", "diagnostic_form_token=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0");
    return response;
  } catch (error) {
    return handleApiError(error);
  }
}
