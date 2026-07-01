#!/usr/bin/env node
/**
 * pluggy-mcp-server — servidor MCP remoto (streamable HTTP), SOMENTE LEITURA.
 * Expoe contas, saldos, transacoes e investimentos do Pluggy para um agente.
 * NAO expoe nenhuma operacao de pagamento/transferencia.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import express from "express";
import { z } from "zod";
import {
  configuredItemIds,
  getItem,
  listAccounts,
  getRealtimeBalance,
  listTransactions,
  listInvestments,
  PluggyError,
} from "./pluggyClient.js";

const CHARACTER_LIMIT = 25000;

function maskNumber(n?: string): string | undefined {
  if (!n) return n;
  const s = String(n);
  return s.length <= 4 ? s : "****" + s.slice(-4);
}
function errText(e: unknown): string {
  if (e instanceof PluggyError) {
    if (e.status === 401 || e.status === 403)
      return "Erro: credenciais do Pluggy invalidas ou sem permissao (verifique PLUGGY_CLIENT_ID/SECRET).";
    if (e.status === 404)
      return "Erro: recurso nao encontrado no Pluggy (verifique o itemId/accountId).";
    if (e.status === 429)
      return "Erro: limite de requisicoes do Pluggy excedido. Tente novamente em instantes.";
    return `Erro na API do Pluggy (HTTP ${e.status}).`;
  }
  return `Erro inesperado: ${e instanceof Error ? e.message : String(e)}`;
}
function ok(structured: Record<string, unknown>) {
  let text = JSON.stringify(structured, null, 2);
  if (text.length > CHARACTER_LIMIT)
    text = text.slice(0, CHARACTER_LIMIT) + "\n... (resposta truncada)";
  return {
    content: [{ type: "text" as const, text }],
    structuredContent: structured,
  };
}
function fail(e: unknown) {
  return { content: [{ type: "text" as const, text: errText(e) }], isError: true };
}

const RO = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

function buildServer(): McpServer {
  const server = new McpServer({ name: "pluggy-mcp-server", version: "1.0.0" });

  server.registerTool(
    "pluggy_list_items",
    {
      title: "Listar conexoes (items) do Pluggy",
      description:
        "Lista as conexoes bancarias (items) configuradas em PLUGGY_ITEM_IDS, com conector, status e ultima atualizacao. Use para saber quais contas/bancos estao conectados. Somente leitura.",
      inputSchema: {},
      annotations: RO,
    },
    async () => {
      try {
        const ids = configuredItemIds();
        if (!ids.length)
          return ok({
            items: [],
            note: "Nenhum item configurado. Defina PLUGGY_ITEM_IDS (UUIDs das conexoes).",
          });
        const items = await Promise.all(
          ids.map(async (id) => {
            try {
              const it = await getItem(id);
              return {
                id: it.id,
                connector: it.connector?.name,
                status: it.status ?? it.executionStatus,
                lastUpdatedAt: it.lastUpdatedAt,
              };
            } catch (e) {
              return { id, error: errText(e) };
            }
          })
        );
        return ok({ count: items.length, items });
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    "pluggy_list_accounts",
    {
      title: "Listar contas e saldos",
      description:
        "Lista as contas (corrente, poupanca, cartao) e seus saldos para um item (item_id) ou para todos os itens configurados. Retorna saldo, moeda, tipo e numero mascarado, alem do total por moeda. Somente leitura.",
      inputSchema: {
        item_id: z
          .string()
          .optional()
          .describe("UUID do item (conexao). Se omitido, usa todos os PLUGGY_ITEM_IDS."),
      },
      annotations: RO,
    },
    async ({ item_id }) => {
      try {
        const ids = item_id ? [item_id] : configuredItemIds();
        if (!ids.length) return ok({ accounts: [], note: "Nenhum item configurado." });
        const accounts: Array<Record<string, unknown>> = [];
        for (const id of ids) {
          try {
            const r = await listAccounts(id);
            for (const a of r.results || [])
              accounts.push({
                id: a.id,
                itemId: id,
                name: a.name,
                type: a.type,
                subtype: a.subtype,
                number: maskNumber(a.number),
                balance: a.balance,
                currency: a.currencyCode,
              });
          } catch (e) {
            accounts.push({ itemId: id, error: errText(e) });
          }
        }
        const totalsByCurrency: Record<string, number> = {};
        for (const a of accounts) {
          const c = a.currency as string | undefined;
          const b = a.balance as number | undefined;
          if (c && typeof b === "number")
            totalsByCurrency[c] = (totalsByCurrency[c] || 0) + b;
        }
        return ok({ count: accounts.length, totalsByCurrency, accounts });
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    "pluggy_get_realtime_balance",
    {
      title: "Saldo em tempo real de uma conta",
      description:
        "Busca o saldo em tempo real de uma conta diretamente na instituicao, sem sincronizar o item inteiro. Use quando precisar do saldo mais atual de uma conta especifica. Somente leitura.",
      inputSchema: { account_id: z.string().describe("UUID da conta (account).") },
      annotations: RO,
    },
    async ({ account_id }) => {
      try {
        return ok({ accountId: account_id, balance: await getRealtimeBalance(account_id) });
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    "pluggy_list_transactions",
    {
      title: "Listar transacoes de uma conta",
      description:
        "Lista transacoes de uma conta (account_id) em um periodo. Datas no formato AAAA-MM-DD. Retorna descricao, valor, data, categoria, tipo e saldo. Paginado. Somente leitura.",
      inputSchema: {
        account_id: z.string().describe("UUID da conta (account)."),
        from: z.string().optional().describe("Data inicial AAAA-MM-DD."),
        to: z.string().optional().describe("Data final AAAA-MM-DD."),
        page: z.number().int().min(1).default(1).describe("Pagina (default 1)."),
        page_size: z
          .number()
          .int()
          .min(1)
          .max(500)
          .default(100)
          .describe("Itens por pagina (default 100)."),
      },
      annotations: RO,
    },
    async ({ account_id, from, to, page, page_size }) => {
      try {
        const r = await listTransactions(account_id, from, to, page, page_size);
        const results = (r.results || []).map((t) => ({
          id: t.id,
          date: t.date,
          description: t.description,
          amount: t.amount,
          category: t.category,
          type: t.type,
          balance: t.balance,
          currency: t.currencyCode,
        }));
        return ok({
          accountId: account_id,
          page: r.page ?? page,
          total: r.total,
          totalPages: r.totalPages,
          count: results.length,
          transactions: results,
        });
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    "pluggy_list_investments",
    {
      title: "Listar investimentos",
      description:
        "Lista os investimentos de um item (item_id) ou de todos os itens configurados. Somente leitura.",
      inputSchema: {
        item_id: z
          .string()
          .optional()
          .describe("UUID do item. Se omitido, usa todos os PLUGGY_ITEM_IDS."),
      },
      annotations: RO,
    },
    async ({ item_id }) => {
      try {
        const ids = item_id ? [item_id] : configuredItemIds();
        if (!ids.length) return ok({ investments: [], note: "Nenhum item configurado." });
        const investments: unknown[] = [];
        for (const id of ids) {
          try {
            const r = await listInvestments(id);
            for (const inv of r.results || []) investments.push(inv);
          } catch (e) {
            investments.push({ itemId: id, error: errText(e) });
          }
        }
        return ok({ count: investments.length, investments });
      } catch (e) {
        return fail(e);
      }
    }
  );

  return server;
}

const app = express();
app.use(express.json({ limit: "4mb" }));

const MCP_AUTH_TOKEN = process.env.MCP_AUTH_TOKEN;

app.get("/health", (_req, res) => {
  res.json({ status: "ok", service: "pluggy-mcp-server" });
});

app.post("/mcp", async (req, res) => {
  if (MCP_AUTH_TOKEN) {
    const auth = req.headers["authorization"];
    if (auth !== `Bearer ${MCP_AUTH_TOKEN}`) {
      res
        .status(401)
        .json({ jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized" }, id: null });
      return;
    }
  }
  try {
    const server = buildServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on("close", () => {
      transport.close();
      server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (e) {
    if (!res.headersSent)
      res
        .status(500)
        .json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
  }
});

app.post("/webhook", (req, res) => {
  const b = (req.body || {}) as Record<string, unknown>;
  const evt = (b.event || b.eventType || "unknown") as string;
  console.error("[webhook] Pluggy event:", evt, JSON.stringify(b).slice(0, 500));
  res.status(200).json({ received: true });
});

const port = parseInt(process.env.PORT || "3000", 10);
app.listen(port, () => {
  console.error(`pluggy-mcp-server ouvindo em http://0.0.0.0:${port}/mcp`);
});
