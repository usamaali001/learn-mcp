import { mcpHandler } from "./handler";

// Cloudflare's docs say not to export the handler directly as the default export,
// so we wrap it in an ordinary fetch handler. The handler itself is built once, in src/handler.ts.
export default {
  fetch(request, env, ctx) {
    return mcpHandler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
