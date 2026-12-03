export type SubmissionDeliveryRule = "standard" | "mentorship_consultation";

export function submissionReviewMessage(caseNumber: string, deliveryRule: SubmissionDeliveryRule = "standard") {
  if (deliveryRule === "mentorship_consultation") {
    return `O simulador ${caseNumber} foi recebido e encaminhado para análise pelas nossas consultoras. Como você é cliente da Mentoria, essa leitura será preparada para apoiar sua consulta one-on-one.`;
  }
  return `O simulador ${caseNumber} foi recebido e encaminhado para análise pelas nossas consultoras. Agora, elas vão revisar suas respostas com calma e de forma individual para preparar uma devolutiva personalizada.`;
}

export function submissionDeliveryMessage(deliveryRule: SubmissionDeliveryRule = "standard") {
  if (deliveryRule === "mentorship_consultation") {
    return "Como você é cliente da Mentoria, a entrega do seu Simulador será liberada após a marcação da sua consulta one-on-one com a consultora. Você pode programar esse agendamento no momento mais adequado ao seu planejamento.";
  }
  return "Este processo leva, em média, até 7 dias úteis a partir do recebimento das suas respostas.";
}
