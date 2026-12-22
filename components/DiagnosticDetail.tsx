"use client";
/* eslint-disable @typescript-eslint/no-explicit-any -- Generic JSON helper supports multiple API contracts. */

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowUpRight,
  Ban,
  Brain,
  CalendarDays,
  CircleDollarSign,
  Clock3,
  Eye,
  FileText,
  Mail,
  MapPin,
  Pencil,
  Plus,
  Send,
  ShieldAlert,
  Sparkles,
  UserRound,
} from "lucide-react";
import { diagnosticSections } from "../lib/questions";
import type { AiAssessment, FormAnswers } from "../lib/types";
import { getBrowserSupabase } from "../lib/supabase";
import { getCaseStatusLabel, getReviewStatusLabel } from "../lib/status-labels";
import { DashboardError, DashboardLoading } from "./DashboardData";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "./ui/alert-dialog";
import { Button } from "./ui/button";
import { useCaseLockLifecycle } from "./useCaseLockLifecycle";

export type CaseDetailData = {
  case: {
    id: string;
    case_number: string;
    status: string;
    objective: string | null;
    submitted_at: string | null;
    updated_at: string;
    assigned_consultant_id: string | null;
    mentorship_consultation_scheduled_at?: string | null;
    source_metadata?: Record<string, unknown> | null;
  };
  client: { full_name: string; email_display: string };
  answers: FormAnswers;
  assessment: {
    id: string;
    version: number;
    structured_result: AiAssessment;
    created_at: string;
  } | null;
  review: { id: string; version: number; status: string; updated_at: string } | null;
  history: Array<{
    id: string;
    from_status: string | null;
    to_status: string;
    note: string | null;
    created_at: string;
  }>;
  delivery_window?: {
    purchase_date: string | null;
    purchase_event: string | null;
    submitted_at: string | null;
    delivery_release_at: string | null;
    delivery_rule: "standard" | "mentorship_consultation";
    mentorship_consultation_scheduled_at: string | null;
    eligible_to_send: boolean;
    can_override_wait_period: boolean;
    message: string;
  };
};

export async function detailFetch<T = any>(
  path: string,
  init?: RequestInit,
): Promise<T> {
  const { data } = await getBrowserSupabase().auth.getSession();
  const response = await fetch(path, {
    ...init,
    headers: {
      ...(init?.headers ?? {}),
      Authorization: `Bearer ${data.session?.access_token ?? ""}`,
    },
  });
  const result = (await response.json()) as T & { error?: string };
  if (!response.ok) {
    throw new Error(result.error ?? "Falha na operação.");
  }
  return result;
}

export function DiagnosticDetailClient({ caseId }: { caseId: string }) {
  const [data, setData] = useState<CaseDetailData | null>(null);
  const [error, setError] = useState("");
  const [readOnly, setReadOnly] = useState(false);
  const [creating, setCreating] = useState(false);
  const [requestingAdjustment, setRequestingAdjustment] = useState(false);
  const [resendingFinalDelivery, setResendingFinalDelivery] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [adjustmentDialogOpen, setAdjustmentDialogOpen] = useState(false);
  const [resendDeliveryDialogOpen, setResendDeliveryDialogOpen] = useState(false);
  const [cancelDialogOpen, setCancelDialogOpen] = useState(false);
  const [actionError, setActionError] = useState("");
  const [actionSuccess, setActionSuccess] = useState("");
  const searchParams = useSearchParams();

  useCaseLockLifecycle(caseId, !readOnly && data?.case.status !== "cancelled");

  useEffect(() => {
    let active = true;

    async function loadCase() {
      try {
        const caseDetail = await detailFetch<CaseDetailData>(`/api/dashboard/cases/${caseId}`);
        if (active) {
          setData(caseDetail);
          setReadOnly(false);
        }
      } catch (fetchError) {
        const message = fetchError instanceof Error ? fetchError.message : "";
        if (!message.includes("já está em revisão")) throw fetchError;

        const caseDetail = await detailFetch<CaseDetailData>(`/api/dashboard/cases/${caseId}?readOnly=1`);
        if (active) {
          setData(caseDetail);
          setReadOnly(true);
        }
      }
    }

    loadCase().catch((fetchError) => {
      if (!active) return;
      setError(
        fetchError instanceof Error
          ? fetchError.message
          : "Não foi possível abrir o simulador.",
      );
    });

    return () => { active = false; };
  }, [caseId]);

  if (error) {
    return <DashboardError title="Simulador indisponível" detail={error} />;
  }

  if (!data) {
    return <DashboardLoading />;
  }

  const ai = data.assessment?.structured_result;
  const delivered = data.case.status === "sent";
  const approved = data.case.status === "approved";
  const sending = data.case.status === "sending";
  const cancelled = data.case.status === "cancelled";
  const canCancel = !["sent", "sending", "cancelled", "archived"].includes(data.case.status);
  const isMentorship = data.delivery_window?.delivery_rule === "mentorship_consultation";
  const sourceMetadata = data.case.source_metadata && typeof data.case.source_metadata === "object"
    ? data.case.source_metadata
    : {};
  const adjustmentDraft = data.case.status === "client_draft" && sourceMetadata.source === "client_adjustment";
  const canRequestClientAdjustment = !["client_draft", "sending", "sent", "cancelled", "archived"].includes(data.case.status);
  const adjustmentEmailFailed = searchParams?.get("adjustmentLink") === "failed";

  async function createReassessment() {
    setCreating(true);
    setActionError("");
    try {
      const result = await detailFetch<{ editUrl: string }>(
        `/api/dashboard/cases/${caseId}/reassessment`,
        { method: "POST" },
      );
      window.location.assign(result.editUrl);
    } catch (creationError) {
      setActionError(
        creationError instanceof Error
          ? creationError.message
          : "Não foi possível criar o novo simulador.",
      );
      setCreating(false);
    }
  }

  async function cancelSimulator() {
    setCancelling(true);
    setActionError("");
    try {
      await detailFetch(`/api/dashboard/cases/${caseId}/cancel`, { method: "POST" });
      const refreshed = await detailFetch<CaseDetailData>(`/api/dashboard/cases/${caseId}`);
      setData(refreshed);
      setCancelDialogOpen(false);
    } catch (cancelError) {
      setActionError(
        cancelError instanceof Error
          ? cancelError.message
          : "Não foi possível cancelar o simulador.",
      );
    } finally {
      setCancelling(false);
    }
  }

  async function requestClientAdjustment() {
    setRequestingAdjustment(true);
    setActionError("");
    try {
      const result = await detailFetch<{ caseId: string; emailSent: boolean }>(
        `/api/dashboard/cases/${caseId}/client-adjustment`,
        { method: "POST" },
      );
      window.location.assign(
        `/dashboard/diagnosticos/${result.caseId}?adjustmentLink=${result.emailSent ? "sent" : "failed"}`,
      );
    } catch (adjustmentError) {
      setActionError(
        adjustmentError instanceof Error
          ? adjustmentError.message
          : "Não foi possível solicitar os ajustes ao cliente.",
      );
      setRequestingAdjustment(false);
    }
  }

  async function resendAdjustmentLink() {
    setRequestingAdjustment(true);
    setActionError("");
    try {
      const result = await detailFetch<{ emailSent: boolean }>(
        `/api/dashboard/cases/${caseId}/adjustment-link`,
        { method: "POST" },
      );
      if (!result.emailSent) {
        throw new Error("O novo link foi preparado, mas o e-mail não pôde ser enviado. Tente reenviar novamente.");
      }
    } catch (adjustmentError) {
      setActionError(
        adjustmentError instanceof Error
          ? adjustmentError.message
          : "Não foi possível reenviar o link de ajustes.",
      );
    } finally {
      setRequestingAdjustment(false);
    }
  }

  async function resendFinalDelivery() {
    setResendingFinalDelivery(true);
    setActionError("");
    setActionSuccess("");
    try {
      await detailFetch(`/api/dashboard/cases/${caseId}/resend-final-delivery`, { method: "POST" });
      setResendDeliveryDialogOpen(false);
      setActionSuccess("Resultado reenviado com um novo link de acesso e o arquivo original, quando aplicável.");
    } catch (resendError) {
      setActionError(
        resendError instanceof Error
          ? resendError.message
          : "Não foi possível reenviar o resultado agora.",
      );
    } finally {
      setResendingFinalDelivery(false);
    }
  }

  return (
    <>
      <div className="detail-back">
        <Link href="/dashboard/diagnosticos">
          <ArrowLeft /> Simuladores
        </Link>
        <span>{data.case.case_number}</span>
      </div>

      <header className="detail-heading">
        <div>
          <p className="eyebrow">{delivered ? "Simulador enviado" : cancelled ? "Simulador cancelado" : "Caso em análise"}</p>
          <h1>{data.client.full_name}</h1>
          <p>
            {data.client.email_display} · {data.case.objective ?? "Objetivo não definido"}
          </p>
          {isMentorship && <span className="detail-mentorship-badge">Cliente da Mentoria</span>}
        </div>

        <div className="detail-action-group">
          {readOnly && (
            <p className="detail-read-only-message" role="status">
              Este simulador está em edição por outra consultora. Você pode consultar o conteúdo, mas não alterá-lo agora.
            </p>
          )}
          <div className="detail-actions">
            {readOnly ? (
              <Link className="secondary-button" href={`/dashboard/diagnosticos/${caseId}/relatorio`}>
                <Eye /> {delivered ? "Ver resultado enviado" : "Ver parecer atual"}
              </Link>
            ) : cancelled ? (
              <p className="detail-cancelled-message" role="status">
                <Ban /> A entrega deste simulador foi cancelada.
              </p>
            ) : delivered ? (
              <>
                <Link
                  className="secondary-button"
                  href={`/dashboard/diagnosticos/${caseId}/parecer`}
                >
                  <Pencil /> Editar parecer
                </Link>
                <Link
                  className="secondary-button"
                  href={`/dashboard/diagnosticos/${caseId}/relatorio`}
                >
                  <Eye /> Ver resultado enviado
                </Link>
                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => setResendDeliveryDialogOpen(true)}
                  disabled={resendingFinalDelivery}
                >
                  <Mail /> Reenviar resultado
                </button>
                <Button type="button" onClick={createReassessment} disabled={creating}>
                  <Plus /> {creating ? "Preparando…" : "Novo simulador"}
                </Button>
              </>
            ) : approved ? (
              <>
                <Link
                  className="secondary-button"
                  href={`/dashboard/diagnosticos/${caseId}/parecer`}
                >
                  <Pencil /> Editar parecer
                </Link>
                <Link
                  className="secondary-button"
                  href={`/dashboard/diagnosticos/${caseId}/relatorio`}
                >
                  <Eye /> Ver parecer aprovado
                </Link>
                <Link className="primary-button" href={`/dashboard/diagnosticos/${caseId}/email`}>
                  <Send /> Preparar entrega
                </Link>
              </>
            ) : sending ? (
              <Link className="primary-button" href={`/dashboard/diagnosticos/${caseId}/relatorio`}>
                <Eye /> Acompanhar envio
              </Link>
            ) : adjustmentDraft ? (
              <Button type="button" onClick={resendAdjustmentLink} disabled={requestingAdjustment}>
                <Mail /> {requestingAdjustment ? "Enviando…" : "Reenviar link de ajustes"}
              </Button>
            ) : (
              <>
                <Link className="secondary-button" href={`/dashboard/diagnosticos/${caseId}/email`}>
                  <Mail /> Pedir informações
                </Link>
                <Link className="primary-button" href={`/dashboard/diagnosticos/${caseId}/parecer`}>
                  <Pencil /> {data.review ? "Editar parecer" : "Iniciar parecer"}
                </Link>
              </>
            )}
            {!readOnly && canRequestClientAdjustment && (
              <button
                type="button"
                className="secondary-button"
                onClick={() => setAdjustmentDialogOpen(true)}
                disabled={requestingAdjustment}
              >
                <Pencil /> Solicitar ajustes
              </button>
            )}
            {!readOnly && canCancel && (
              <button
                type="button"
                className="secondary-button detail-cancel-button"
                onClick={() => setCancelDialogOpen(true)}
                disabled={cancelling}
              >
                <Ban /> {cancelling ? "Cancelando…" : "Cancelar simulador"}
              </button>
            )}
          </div>

          {actionError && (
            <p className="detail-action-error" role="alert">
              {actionError}
            </p>
          )}
          {actionSuccess && <p className="detail-action-success" role="status">{actionSuccess}</p>}
          {adjustmentEmailFailed && (
            <p className="detail-action-error" role="alert">
              A cópia para ajustes foi criada, mas o e-mail não foi enviado. Use “Reenviar link de ajustes”.
            </p>
          )}
        </div>
      </header>

      <AlertDialog
        open={cancelDialogOpen}
        onOpenChange={(open) => {
          if (!cancelling) setCancelDialogOpen(open);
        }}
      >
        <AlertDialogContent className="dashboard-dialog-content">
          <AlertDialogHeader>
            <p className="eyebrow"><Ban /> Cancelamento</p>
            <AlertDialogTitle>Cancelar este simulador?</AlertDialogTitle>
            <AlertDialogDescription>
              As respostas e o histórico serão preservados. A entrega será interrompida, os links de acesso serão revogados e este caso não poderá voltar ao fluxo de revisão.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {actionError && <p className="detail-dialog-error" role="alert">{actionError}</p>}
          <AlertDialogFooter>
            <AlertDialogCancel asChild>
              <Button
                type="button"
                variant="outline"
                className="!border-[var(--ink)] !bg-[var(--ink)] !text-white hover:!bg-[var(--ink-soft)] hover:!text-white"
                disabled={cancelling}
              >
                Manter simulador
              </Button>
            </AlertDialogCancel>
            <Button
              type="button"
              className="detail-dialog-confirm"
              onClick={cancelSimulator}
              disabled={cancelling}
            >
              <Ban /> {cancelling ? "Cancelando…" : "Confirmar cancelamento"}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={resendDeliveryDialogOpen}
        onOpenChange={(open) => {
          if (!resendingFinalDelivery) setResendDeliveryDialogOpen(open);
        }}
      >
        <AlertDialogContent className="dashboard-dialog-content">
          <AlertDialogHeader>
            <p className="eyebrow"><Mail /> Reenvio do resultado</p>
            <AlertDialogTitle>Reenviar este resultado?</AlertDialogTitle>
            <AlertDialogDescription>
              Enviaremos o resultado novamente para {data.client.email_display} com um novo link pessoal e, quando a entrega original incluía PDF, também com o arquivo atualizado. O link anterior não será revogado.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {actionError && <p className="detail-dialog-error" role="alert">{actionError}</p>}
          <AlertDialogFooter>
            <AlertDialogCancel asChild>
              <Button type="button" variant="outline" disabled={resendingFinalDelivery}>
                Manter como está
              </Button>
            </AlertDialogCancel>
            <Button
              type="button"
              className="detail-dialog-confirm"
              onClick={resendFinalDelivery}
              disabled={resendingFinalDelivery}
            >
              <Mail /> {resendingFinalDelivery ? "Reenviando…" : "Confirmar reenvio"}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={adjustmentDialogOpen}
        onOpenChange={(open) => {
          if (!requestingAdjustment) setAdjustmentDialogOpen(open);
        }}
      >
        <AlertDialogContent className="dashboard-dialog-content">
          <AlertDialogHeader>
            <p className="eyebrow"><Pencil /> Ajustes do cliente</p>
            <AlertDialogTitle>Enviar uma cópia para ajustes?</AlertDialogTitle>
            <AlertDialogDescription>
              A versão atual será preservada no histórico e arquivada. A cliente receberá por e-mail uma cópia pré-preenchida para revisar e enviar novamente.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {actionError && <p className="detail-dialog-error" role="alert">{actionError}</p>}
          <AlertDialogFooter>
            <AlertDialogCancel asChild>
              <Button type="button" variant="outline" disabled={requestingAdjustment}>
                Manter versão atual
              </Button>
            </AlertDialogCancel>
            <Button
              type="button"
              className="detail-dialog-confirm"
              onClick={requestClientAdjustment}
              disabled={requestingAdjustment}
            >
              <Mail /> {requestingAdjustment ? "Preparando…" : "Enviar link de ajustes"}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <div className="detail-layout">
        <main className="detail-content">
          <section className="assessment-hero">
            <div className="score-ring">
              <strong>{ai?.overallScore ?? "—"}</strong>
              <small>/ 100</small>
            </div>
            <div>
              <p className="eyebrow">
                <Brain /> Leitura automática · rascunho interno
              </p>
              <h2>{ai ? `Preparo ${ai.readinessLevel}` : "Análise ainda não concluída"}</h2>
              <p>
                {ai?.executiveSummary ??
                  "O caso está aguardando o processamento estruturado da análise preliminar."}
              </p>
            </div>
          </section>

          {ai && (
            <>
              <section className="analysis-grid">
                <AnalysisCard
                  title="Pontos fortes"
                  icon={<Sparkles />}
                  items={ai.strengths}
                  tone="success"
                />
                <AnalysisCard
                  title="Riscos principais"
                  icon={<ShieldAlert />}
                  items={ai.risks}
                  tone="warning"
                />
              </section>

              {ai.technicalAlerts.length > 0 && (
                <section className="technical-alerts">
                  <header>
                    <AlertTriangle />
                    <div>
                      <p className="eyebrow">Atenção técnica</p>
                      <h2>Validação profissional necessária</h2>
                    </div>
                  </header>
                  <ul>
                    {ai.technicalAlerts.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                  <p>
                    Alertas não determinam elegibilidade e não devem ser convertidos automaticamente em conclusões.
                  </p>
                </section>
              )}

              <section className="priority-timeline">
                <p className="eyebrow">
                  <Clock3 /> Plano de preparação
                </p>
                <h2>Prioridades por horizonte</h2>
                <div>
                  <PriorityColumn label="3 meses" items={ai.priorities.threeMonths} />
                  <PriorityColumn label="6 meses" items={ai.priorities.sixMonths} />
                  <PriorityColumn label="12 meses" items={ai.priorities.twelveMonths} />
                </div>
              </section>

              <section className="analysis-grid">
                <AnalysisCard
                  title="Compatibilidade regional"
                  icon={<MapPin />}
                  items={ai.regionalCompatibility}
                />
                <AnalysisCard
                  title="Estimativa financeira"
                  icon={<CircleDollarSign />}
                  items={[ai.initialInvestmentRange, ai.recommendedReserve]}
                />
              </section>
            </>
          )}

          <section className="original-answers">
            <header>
              <div>
                <p className="eyebrow">
                  <UserRound /> Fonte original
                </p>
                <h2>Respostas do cliente</h2>
              </div>
              <span>Somente leitura</span>
            </header>

            {diagnosticSections.map((section) => (
              <details key={section.key}>
                <summary>
                  <span>{section.number}</span>
                  {section.title}
                  <small>
                    {section.questions.filter((question) => data.answers[question.key] !== undefined).length} respostas
                  </small>
                </summary>
                <dl>
                  {section.questions
                    .filter(
                      (question) =>
                        data.answers[question.key] !== undefined && data.answers[question.key] !== "",
                    )
                    .map((question) => (
                      <div key={question.key}>
                        <dt>{question.label}</dt>
                        <dd>
                          {Array.isArray(data.answers[question.key])
                            ? (data.answers[question.key] as string[]).join(", ")
                            : String(data.answers[question.key])}
                        </dd>
                      </div>
                    ))}
                </dl>
              </details>
            ))}
          </section>
        </main>

        <aside className="detail-sidebar">
          <section>
            <p className="eyebrow">Estado do caso</p>
            <span className={`status-pill status-${data.case.status}`}>
              {getCaseStatusLabel(data.case.status)}
            </span>
            <dl>
              <div>
                <dt>
                  <CalendarDays /> Enviado
                </dt>
                <dd>
                  {data.case.submitted_at ? new Date(data.case.submitted_at).toLocaleDateString("pt-BR") : "Ainda não"}
                </dd>
              </div>
              <div>
                <dt>
                  <Clock3 /> Atualizado
                </dt>
                <dd>{new Date(data.case.updated_at).toLocaleString("pt-BR")}</dd>
              </div>
              <div>
                <dt>
                  <FileText /> Parecer
                </dt>
                <dd>
                  {data.review
                    ? `v${data.review.version} · ${getReviewStatusLabel(data.review.status)}`
                    : "Não iniciado"}
                </dd>
              </div>
              {isMentorship && (
                <div>
                  <dt>
                    <Sparkles /> Produto
                  </dt>
                  <dd>Mentoria</dd>
                </div>
              )}
            </dl>
          </section>

          <section className="quick-links">
            <p className="eyebrow">Ações</p>
            <Link href={`/dashboard/diagnosticos/${caseId}/relatorio`}>
              {delivered ? "Ver resultado enviado" : "Pré-visualizar relatório"} <ArrowUpRight />
            </Link>
            {!delivered && !sending && !cancelled && (
              <Link href={`/dashboard/diagnosticos/${caseId}/email`}>
                Preparar e-mail <ArrowUpRight />
              </Link>
            )}
          </section>

          <section className="timeline">
            <p className="eyebrow">Linha do tempo</p>
            {data.history.map((event) => (
              <div key={event.id}>
                <span />
                <strong>{getCaseStatusLabel(event.to_status)}</strong>
                <small>{new Date(event.created_at).toLocaleString("pt-BR")}</small>
              </div>
            ))}
          </section>
        </aside>
      </div>
    </>
  );
}

function AnalysisCard({
  title,
  icon,
  items,
  tone = "",
}: {
  title: string;
  icon: React.ReactNode;
  items: string[];
  tone?: string;
}) {
  return (
    <article className={`analysis-card ${tone}`}>
      <header>
        {icon}
        <h2>{title}</h2>
      </header>
      <ul>
        {items.length ? items.map((item) => <li key={item}>{item}</li>) : <li>Nenhum item registrado.</li>}
      </ul>
    </article>
  );
}

function PriorityColumn({ label, items }: { label: string; items: string[] }) {
  return (
    <article>
      <b>{label}</b>
      <ol>
        {items.map((item, index) => (
          <li key={item}>
            <span>{index + 1}</span>
            {item}
          </li>
        ))}
      </ol>
    </article>
  );
}
