/**
 * Pluggy API client — read-only.
 * Auth: POST /auth {clientId, clientSecret} -> {apiKey}. apiKey vira header X-API-KEY (~2h TTL).
 * Credenciais lidas de variaveis de ambiente e NUNCA hardcoded.
 */

const BASE = process.env.PLUGGY_BASE_URL || "https://api.pluggy.ai";

export class PluggyError extends Error {
  constructor(public status: number, public body: string) {
    super(`Pluggy API ${status}: ${body.slice(0, 300)}`);
    this.name = "PluggyError";
  }
}

// ---- Shapes minimas (apenas campos usados) ----
export interface PluggyItem {
  id: string;
  status?: string;
  executionStatus?: string;
  connector?: { name?: string; institutionUrl?: string };
  lastUpdatedAt?: string;
  createdAt?: string;
}
export interface PluggyAccount {
  id: string;
  itemId?: string;
  type?: string;
  subtype?: string;
  name?: string;
  number?: string;
  balance?: number;
  currencyCode?: string;
}
export interface PluggyTransaction {
  id: string;
  description?: string;
  amount?: number;
  date?: string;
  category?: string;
  type?: string;
  balance?: number;
  currencyCode?: string;
}
export interface Paginated<T> {
  total?: number;
  totalPages?: number;
  page?: number;
  results: T[];
}

let cachedKey: { key: string; expires: number } | null = null;

async function rawFetch<T>(
  path: string,
  opts: {
    method?: string;
    body?: unknown;
    apiKey?: string;
    query?: Record<string, string | number | undefined>;
  } = {}
): Promise<T> {
  const url = new URL(path.startsWith("http") ? path : BASE + path);
  if (opts.query) {
    for (const [k, v] of Object.entries(opts.query)) {
      if (v !== undefined && v !== "") url.searchParams.set(k, String(v));
    }
  }
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (opts.apiKey) headers["X-API-KEY"] = opts.apiKey;

  const res = await fetch(url, {
    method: opts.method || "GET",
    headers,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new PluggyError(res.status, text);
  }
  return (await res.json()) as T;
}

async function getApiKey(): Promise<string> {
  const now = Date.now();
  if (cachedKey && cachedKey.expires > now) return cachedKey.key;
  const clientId = process.env.PLUGGY_CLIENT_ID;
  const clientSecret = process.env.PLUGGY_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    throw new Error(
      "PLUGGY_CLIENT_ID e/ou PLUGGY_CLIENT_SECRET nao configurados no ambiente."
    );
  }
  const data = await rawFetch<{ apiKey: string }>("/auth", {
    method: "POST",
    body: { clientId, clientSecret },
  });
  cachedKey = { key: data.apiKey, expires: now + 100 * 60 * 1000 }; // ~100 min
  return data.apiKey;
}

/** GET com refresh automatico da apiKey em 401/403. */
export async function apiGet<T>(
  path: string,
  query?: Record<string, string | number | undefined>
): Promise<T> {
  let key = await getApiKey();
  try {
    return await rawFetch<T>(path, { apiKey: key, query });
  } catch (e) {
    if (e instanceof PluggyError && (e.status === 401 || e.status === 403)) {
      cachedKey = null;
      key = await getApiKey();
      return await rawFetch<T>(path, { apiKey: key, query });
    }
    throw e;
  }
}

export function configuredItemIds(): string[] {
  return (process.env.PLUGGY_ITEM_IDS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

// ---- Chamadas de dominio (somente leitura) ----
export const getItem = (id: string) => apiGet<PluggyItem>(`/items/${id}`);
export const listAccounts = (itemId: string) =>
  apiGet<Paginated<PluggyAccount>>("/accounts", { itemId });
export const getRealtimeBalance = (accountId: string) =>
  apiGet<unknown>(`/accounts/${accountId}/balance`);
export const listTransactions = (
  accountId: string,
  from?: string,
  to?: string,
  page = 1,
  pageSize = 100
) =>
  apiGet<Paginated<PluggyTransaction>>("/transactions", {
    accountId,
    from,
    to,
    page,
    pageSize,
  });
export const listInvestments = (itemId: string) =>
  apiGet<Paginated<unknown>>("/investments", { itemId });
