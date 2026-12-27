import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db/client";
import { thresholdFor } from "../search/embedding";
import { type FoundProduct, closeEnough, nearestProducts } from "../search/store";
import { embedder } from "../search/worker-embedder";
import type { TenantContext } from "../tenant/context";
import { databaseFailure, embeddingFailure } from "./errors";
import { SearchQuestion } from "./search-sales-policy";

/**
 * find_products: products of the signed-in company whose description is closest in MEANING to what the user
 * wants ("something to sweeten tea" finds honey and sugar, though neither description has to say "sweeten tea").
 *
 * Like the policy search it abstains below the threshold, so "do you sell car tyres?" gets "nothing like that"
 * rather than the least unrelated product.
 */

const FindProductsInput = z.object({
  looking_for: SearchQuestion.describe("What the user wants, in their own words, e.g. \"something to sweeten tea\"."),
});

const Product = z.object({
  name: z.string().describe("The product's exact name, as create_order needs it."),
  category: z.string(),
  list_price: z.string().describe("Today's catalog price, as text with two decimals."),
  description: z.string(),
  similarity: z.number().describe("How close the product is in meaning: 1 is the same, 0 is unrelated."),
});

export const FindProductsOutput = z.object({
  abstained: z.boolean().describe("true when no product is close enough to the request. Then there are no products."),
  message: z.string().describe("What to do with this result."),
  products: z.array(Product).describe("Up to three products, closest first."),
  threshold: z.number().describe("The lowest similarity this search accepts."),
});

const CHECK_THEM =
  "These are the closest products in the company's catalog. Offer only the ones whose description really fits the request, " +
  "by their exact name. The search returns at most three, so there may be others.";
const NOTHING_FITS =
  "No product in this company's catalog is close enough to the request. Tell the user that nothing in the catalog fits. " +
  "Don't suggest a product the catalog doesn't have.";
const NOT_SEARCHABLE =
  "This company has no products with a searchable description yet. Tell the user that searching the catalog by meaning " +
  "isn't set up for their company.";

export function registerFindProducts(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "find_products",
    {
      title: "Find products by meaning",
      description:
        "Finds up to three products in the signed-in user's company catalog that are closest in meaning to what the user " +
        "describes, such as \"something to sweeten tea\" or \"flour for flatbread\", with category, price and " +
        "description. Use it when the user describes a product instead of naming it. If it returns abstained: true, say " +
        "that nothing in the catalog fits. It doesn't show stock levels or sales figures: use get_sales_summary for sales.",
      inputSchema: FindProductsInput,
      outputSchema: FindProductsOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ looking_for }) => {
      const embed = embedder();
      let vector: number[];
      try {
        [vector] = (await embed.embed([looking_for])) as [number[]];
      } catch (error) {
        return embeddingFailure("find_products", error);
      }
      let nearest: FoundProduct[];
      try {
        nearest = await forTenant(tenant, (db) => nearestProducts(db, tenant.orgId, vector, embed.model));
      } catch (error) {
        return databaseFailure("find_products", error, "Try again in a moment.");
      }
      const threshold = thresholdFor(embed.model, "products");
      const products = closeEnough(nearest, threshold);
      const abstained = products.length === 0;
      const message = nearest.length === 0 ? NOT_SEARCHABLE : abstained ? NOTHING_FITS : CHECK_THEM;
      const lines = products.map((p) => `- ${p.name} (${p.category}), ${p.list_price}, similarity ${p.similarity.toFixed(2)}: ${p.description}`);
      return {
        content: [{ type: "text", text: [...lines, ...(lines.length > 0 ? [""] : []), message].join("\n") }],
        structuredContent: { abstained, message, products, threshold },
      };
    },
  );
}
