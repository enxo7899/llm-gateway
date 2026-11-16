/** Token estimates and cost maths. Money is kept in integer micro-EUR so sums never drift. */

/** Rough token count (about 4 characters per token). Used only for budget reservation. */
export function estimateTokens(text) {
  return Math.max(1, Math.ceil(text.length / 4));
}

/**
 * Actual cost in micro-EUR, rounded up so we never under-count.
 * @param {import('./config.js').Model} model
 * @param {{prompt_tokens: number, completion_tokens: number}} usage
 */
export function costMicro(model, usage) {
  return Math.ceil(usage.prompt_tokens * model.inPerM + usage.completion_tokens * model.outPerM);
}

/** The most this call could cost if the model uses every allowed output token. */
export function worstCaseMicro(model, promptTokens, maxTokens) {
  return costMicro(model, { prompt_tokens: promptTokens, completion_tokens: maxTokens });
}

export const microToEur = (micro) => micro / 1e6;
export const eurToMicro = (eur) => Math.round(eur * 1e6);
