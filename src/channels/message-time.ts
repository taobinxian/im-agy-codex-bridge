export function messageCreationTime(value?: string | number): { createdAtMs?: number } {
  const digits = String(value ?? '').trim();
  if (!/^\d{10}(?:\d{3})?$/.test(digits)) return {};
  return { createdAtMs: Number(digits) * (digits.length === 10 ? 1000 : 1) };
}
