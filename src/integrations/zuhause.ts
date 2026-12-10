/** Client für Dominiks App „Zuhause“ (Aufgaben, Einkaufsliste) über /api/agent/… */
export type ZuhauseConfig = { url: string; token: string };

export function zuhauseConfig(env = process.env): ZuhauseConfig | undefined {
  const token = env.ZUHAUSE_TOKEN?.trim();
  if (!token) return undefined;
  return { url: (env.ZUHAUSE_URL?.trim() || 'https://zuhause.mundil.net').replace(/\/$/, ''), token };
}

export async function zuhause(cfg: ZuhauseConfig, method: 'GET' | 'POST', path: string, body?: unknown): Promise<any> {
  const r = await fetch(`${cfg.url}/api/agent/${path}`, {
    method,
    headers: { authorization: `Bearer ${cfg.token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15_000),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Zuhause antwortet ${r.status}: ${data?.message ?? JSON.stringify(data)}`);
  return data;
}
