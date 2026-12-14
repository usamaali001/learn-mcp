import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { forTenant } from "../db/client";
import type { TenantContext } from "../tenant/context";
import { tenantKey } from "../tenant/keys";
import { databaseFailure, forbidden, toolError } from "./errors";

/**
 * get_company_settings and update_company_settings: each company's own rules (book lesson 19.11),
 * without per-company code.
 *
 * WHERE THEY LIVE: Neon, table company_settings (migration 0008), under row-level security like every
 * company table, in whichever database the company's tier routes to. Neon is the source of truth.
 *
 * THE CACHE: settings are read far more often than they change, so a copy is kept in Workers KV under
 * org:<orgId>:settings, a key built by tenantKey() from the verified company, never from tool input.
 * An update writes Neon first and then deletes the cached copy, so the next read refills it from Neon.
 * KV is eventually consistent: another Cloudflare location may still serve its old copy for up to
 * about 60 seconds, which is fine for settings (and is why KV never holds the source of truth).
 */

/** How long a cached copy may live. The update clears it at once; this only bounds a missed clear. */
const CACHE_TTL_SECONDS = 300;

export const CompanySettings = z.object({
  currency: z.string().describe("ISO 4217 code that money is reported in, e.g. PKR or USD."),
  fiscal_year_start_month: z.number().int().describe("The month (1 to 12) the company's fiscal year starts; 7 is July."),
  sales_threshold: z.string().describe("An order total at or above this counts as a large order, as text with two decimals."),
  updated_at: z.string().nullable().describe("When an admin last changed them (ISO 8601), or null if they are still the defaults."),
});
export type CompanySettings = z.infer<typeof CompanySettings>;

/** What a company with no settings row gets: the column defaults of migration 0008. */
const DEFAULTS: CompanySettings = { currency: "PKR", fiscal_year_start_month: 7, sales_threshold: "0.00", updated_at: null };

const GetCompanySettingsInput = z.object({});

export const UpdateCompanySettingsInput = z
  .object({
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/, "Use a three-letter ISO 4217 code in capitals, such as PKR, USD or EUR.")
      .optional()
      .describe("Optional. The new reporting currency, a three-letter ISO 4217 code in capitals, e.g. \"USD\"."),
    fiscal_year_start_month: z
      .number()
      .int()
      .min(1)
      .max(12)
      .optional()
      .describe("Optional. The month the fiscal year starts, 1 (January) to 12 (December)."),
    sales_threshold: z
      .number()
      .min(0)
      .max(999_999_999_999)
      .optional()
      .describe("Optional. The order total at or above which an order counts as large, e.g. 50000. Kept to two decimals."),
  })
  .refine((value) => Object.values(value).some((field) => field !== undefined), {
    message: "Give at least one setting to change: currency, fiscal_year_start_month or sales_threshold.",
  });
export type UpdateCompanySettingsArgs = z.infer<typeof UpdateCompanySettingsInput>;

type SettingsRow = { currency: string; fiscal_year_start_month: number; sales_threshold: string; updated_at: string };

function fromRow(row: SettingsRow | undefined): CompanySettings {
  if (!row) return DEFAULTS;
  return {
    currency: row.currency,
    fiscal_year_start_month: row.fiscal_year_start_month,
    sales_threshold: row.sales_threshold,
    updated_at: new Date(row.updated_at).toISOString(),
  };
}

/** Exported so test/query-check.test.ts can run it as a role that skips row-level security. */
export const SELECT_SETTINGS = `SELECT currency, fiscal_year_start_month, sales_threshold::text AS sales_threshold, updated_at::text AS updated_at
                           FROM public.company_settings WHERE org_id = $1`;

/** The company's settings: from the KV cache if it has them, otherwise from Neon (then cached). */
export async function readCompanySettings(tenant: TenantContext): Promise<CompanySettings> {
  const key = tenantKey(tenant, "settings");
  const cached = await env.SETTINGS_KV.get<CompanySettings>(key, "json");
  const parsed = CompanySettings.safeParse(cached);
  if (parsed.success) return parsed.data;

  const [row] = await forTenant(tenant, (db) => db.query<SettingsRow>(SELECT_SETTINGS, [tenant.orgId]));
  const settings = fromRow(row);
  await env.SETTINGS_KV.put(key, JSON.stringify(settings), { expirationTtl: CACHE_TTL_SECONDS });
  return settings;
}

/** Writes the changed settings to Neon in one transaction, then clears the company's cached copy. */
export async function writeCompanySettings(tenant: TenantContext, args: UpdateCompanySettingsArgs): Promise<CompanySettings> {
  const [row] = await forTenant(
    tenant,
    (db) =>
      // One statement: create the row with defaults for anything not given, or change only the given fields.
      db.query<SettingsRow>(
        `INSERT INTO public.company_settings AS s (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by)
         VALUES ($1, coalesce($2, 'PKR'), coalesce($3::smallint, 7), coalesce($4::numeric, 0), $5)
         ON CONFLICT (org_id) DO UPDATE SET
           currency                = coalesce($2, s.currency),
           fiscal_year_start_month = coalesce($3::smallint, s.fiscal_year_start_month),
           sales_threshold         = coalesce($4::numeric, s.sales_threshold),
           updated_at              = now(),
           updated_by              = $5
         RETURNING currency, fiscal_year_start_month, sales_threshold::text AS sales_threshold, updated_at::text AS updated_at`,
        [tenant.orgId, args.currency ?? null, args.fiscal_year_start_month ?? null, args.sales_threshold ?? null, tenant.userId],
      ),
    { write: true },
  );
  // Neon has the new values now; drop the old cached copy so the next read refills it from Neon.
  await env.SETTINGS_KV.delete(tenantKey(tenant, "settings"));
  return fromRow(row);
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

function describe(settings: CompanySettings): string {
  return (
    `Currency: ${settings.currency}. Fiscal year starts in ${MONTHS[settings.fiscal_year_start_month - 1]}. ` +
    `Large-order threshold: ${settings.sales_threshold} ${settings.currency}.` +
    (settings.updated_at ? ` Last changed ${settings.updated_at}.` : " These are the defaults; no admin has changed them yet.")
  );
}

export function registerCompanySettings(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description:
        "Shows the signed-in user's company settings: the reporting currency, the month its fiscal year starts, " +
        "and the order total at or above which an order counts as large. Any member may read them. " +
        "Use it when the user asks about their company's currency, fiscal year or large-order threshold.",
      inputSchema: GetCompanySettingsInput,
      outputSchema: CompanySettings,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const settings = await readCompanySettings(tenant);
        return { content: [{ type: "text", text: describe(settings) }], structuredContent: settings };
      } catch (error) {
        return databaseFailure("get_company_settings", error, "Try again in a moment.");
      }
    },
  );

  server.registerTool(
    "update_company_settings",
    {
      title: "Update company settings (admins only)",
      description:
        "Changes one or more of the signed-in user's company settings: currency, fiscal_year_start_month or " +
        "sales_threshold. Settings not given stay as they are. Only company admins may use it; for anyone else " +
        "it returns a 403 error. Use it only when an admin clearly asks to change a setting, and say what changed.",
      inputSchema: UpdateCompanySettingsInput,
      outputSchema: CompanySettings,
      // It changes data, but only to the values given: calling it twice with the same values ends the same.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      // The role was read from the database for THIS request, so a demotion takes effect on the next call.
      if (tenant.role !== "admin") return forbidden("update_company_settings", "admin");
      try {
        const settings = await writeCompanySettings(tenant, args);
        return { content: [{ type: "text", text: `Settings updated. ${describe(settings)}` }], structuredContent: settings };
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "23514") {
          return toolError("That value isn't allowed for this setting. Check the currency code, month (1 to 12) and threshold (0 or more).");
        }
        return databaseFailure("update_company_settings", error, "The settings were not changed. Try again in a moment.");
      }
    },
  );
}
