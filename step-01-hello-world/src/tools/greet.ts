import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// One Zod schema gives the TypeScript type, the runtime check and the JSON Schema the model sees.
const GreetInput = z.object({
  name: z
    .string()
    .trim()
    .min(1, "Give a name to greet, for example \"Ayesha\".")
    .max(100, "Names are limited to 100 characters.")
    .describe("The name of the person to greet, for example \"Ayesha\"."),
});

const GreetOutput = z.object({
  greeting: z.string().describe("The greeting, ready to show to the user."),
});

export function registerGreet(server: McpServer): void {
  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      description:
        "Returns a short, friendly greeting for a person by name. Use it when the user asks you to " +
        "greet or say hello to someone. Not for questions about the time or date: use get_time for those.",
      inputSchema: GreetInput,
      outputSchema: GreetOutput,
      // Reads nothing, changes nothing and talks to no outside system.
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ name }) => {
      const output = { greeting: `Hello, ${name}! Welcome to Stockroom.` };
      return {
        content: [{ type: "text", text: output.greeting }],
        structuredContent: output,
      };
    },
  );
}
