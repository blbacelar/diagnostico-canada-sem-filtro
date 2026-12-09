-- Preserva uma submissão já recebida e cria uma cópia editável para o cliente
-- quando a equipe precisa solicitar correções. A cópia é a única versão ativa.
create or replace function public.create_diagnostic_client_adjustment(
  p_source_case_id uuid,
  p_consultant_id uuid,
  p_case_number text,
  p_token_hash text,
  p_token_expires_at timestamptz
)
returns table (id uuid, case_number text)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  source_case public.diagnostic_cases%rowtype;
  created_case_id uuid := gen_random_uuid();
  copied_objective text;
  copied_answer_count integer;
begin
  if not exists (
    select 1
    from public.diagnostic_consultants
    where user_id = p_consultant_id
      and active = true
  ) then
    raise exception 'A conta informada não possui acesso ativo ao dashboard.' using errcode = '42501';
  end if;

  select *
  into source_case
  from public.diagnostic_cases
  where diagnostic_cases.id = p_source_case_id
    and archived_at is null
  for update;

  if not found then
    raise exception 'Simulador de origem não encontrado.' using errcode = 'P0002';
  end if;

  if source_case.status not in (
    'submitted', 'ai_processing', 'awaiting_triage', 'in_review',
    'awaiting_client', 'ready_for_approval', 'approved', 'processing_error'
  ) then
    raise exception 'Este simulador não pode mais receber ajustes do cliente.' using errcode = 'P0001';
  end if;

  select answer #>> '{}'
  into copied_objective
  from public.diagnostic_answers
  where diagnostic_answers.case_id = source_case.id
    and question_key = 'main_objective'
  limit 1;

  select count(*)
  into copied_answer_count
  from public.diagnostic_answers
  where diagnostic_answers.case_id = source_case.id;

  if copied_answer_count = 0 then
    raise exception 'O simulador não possui respostas para o cliente ajustar.' using errcode = 'P0002';
  end if;

  update public.diagnostic_cases
  set status = 'archived',
      archived_at = now(),
      assigned_consultant_id = null,
      locked_at = null,
      lock_expires_at = null,
      updated_at = now()
  where diagnostic_cases.id = source_case.id;

  update public.diagnostic_access_tokens
  set revoked_at = now()
  where case_id = source_case.id
    and revoked_at is null;

  insert into public.diagnostic_status_history (
    case_id, from_status, to_status, actor_type, actor_user_id, note
  ) values (
    source_case.id, source_case.status, 'archived', 'consultant', p_consultant_id,
    'Versão arquivada para permitir ajustes solicitados ao cliente.'
  );

  insert into public.diagnostic_audit_logs (
    case_id, actor_user_id, actor_type, action, metadata
  ) values (
    source_case.id, p_consultant_id, 'consultant', 'diagnostic.client_adjustment_requested',
    jsonb_build_object('replacementCaseNumber', p_case_number)
  );

  insert into public.diagnostic_cases (
    id, case_number, client_id, status, objective, source_metadata
  ) values (
    created_case_id,
    p_case_number,
    source_case.client_id,
    'client_draft',
    coalesce(nullif(source_case.objective, ''), nullif(copied_objective, '')),
    jsonb_build_object(
      'source', 'client_adjustment',
      'copied_from_case_id', source_case.id,
      'adjustment_requested_by', p_consultant_id
    )
  );

  insert into public.diagnostic_answers (
    case_id, section_key, question_key, answer, schema_version
  )
  select created_case_id, section_key, question_key, answer, schema_version
  from public.diagnostic_answers
  where diagnostic_answers.case_id = source_case.id;

  insert into public.diagnostic_access_tokens (
    case_id, token_hash, expires_at
  ) values (
    created_case_id, p_token_hash, p_token_expires_at
  );

  insert into public.diagnostic_status_history (
    case_id, from_status, to_status, actor_type, actor_user_id, note
  ) values (
    created_case_id, null, 'client_draft', 'consultant', p_consultant_id,
    format('Cópia criada a partir de %s para ajustes solicitados ao cliente.', source_case.case_number)
  );

  insert into public.diagnostic_audit_logs (
    case_id, actor_user_id, actor_type, action, metadata
  ) values (
    created_case_id, p_consultant_id, 'consultant', 'diagnostic.client_adjustment_created',
    jsonb_build_object('sourceCaseId', source_case.id, 'sourceCaseNumber', source_case.case_number)
  );

  return query select created_case_id, p_case_number;
end;
$$;

revoke all on function public.create_diagnostic_client_adjustment(uuid, uuid, text, text, timestamptz) from public, anon, authenticated;
grant execute on function public.create_diagnostic_client_adjustment(uuid, uuid, text, text, timestamptz) to service_role;
