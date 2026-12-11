/** "+49 171 …", "0049…" oder "0171…" (deutsch) → "49171…" */
export function normalizePhone(raw: string): string | undefined {
  let d = raw.replace(/[^\d+]/g, '');
  if (d.startsWith('+')) d = d.slice(1);
  else if (d.startsWith('00')) d = d.slice(2);
  else if (d.startsWith('0')) d = `49${d.slice(1)}`;
  d = d.replace(/\D/g, '');
  return /^\d{8,15}$/.test(d) ? d : undefined;
}
