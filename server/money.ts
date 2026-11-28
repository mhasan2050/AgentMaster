export function usdToMicros(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1_000_000 ||
      Math.abs(value * 100 - Math.round(value * 100)) > 1e-6) {
    throw new Error("Amount must be between £0 and £1,000,000 with at most two decimal places");
  }
  return Math.round(value * 1_000_000);
}

export function costMicros(inputTokens: number, outputTokens: number, inputPrice: number, outputPrice: number): number {
  return Math.ceil(inputTokens * inputPrice + outputTokens * outputPrice);
}

export function reservationMicros(prompt: string, role: string, inputPrice: number, outputPrice: number): number {
  // Byte length is deliberately conservative, but not a provider-guaranteed token bound.
  const estimatedInput = (Buffer.byteLength(prompt) + Buffer.byteLength(role) + 1024) * 2;
  return costMicros(estimatedInput, 512, inputPrice, outputPrice);
}

/**
 * Worst-case reservation for a tool-using run: every step may resend the task, the tool definitions,
 * all tool results so far and all earlier model output.
 */
export function toolRunReservationMicros(
  prompt: string, role: string, toolDefinitionBytes: number,
  limits: { steps: number; calls: number; resultBytes: number; outputTokens: number },
  inputPrice: number, outputPrice: number
): number {
  const stepInput = (Buffer.byteLength(prompt) + Buffer.byteLength(role) + toolDefinitionBytes + 1024 +
    limits.calls * (limits.resultBytes + 512)) * 2 + limits.steps * limits.outputTokens;
  return costMicros(limits.steps * stepInput, limits.steps * limits.outputTokens, inputPrice, outputPrice);
}
