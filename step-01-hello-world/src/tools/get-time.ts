import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// The runtime's Intl API knows every IANA zone, so we ask it rather than keep our own list.
function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

const GetTimeInput = z.object({
  timezone: z
    .string()
    .trim()
    .max(64)
    .refine(isValidTimeZone, {
      message:
        "Unknown time zone. Use an IANA name such as \"Asia/Karachi\", \"Europe/London\" or \"America/New_York\".",
    })
    .optional()
    .describe(
      "IANA time zone name, for example \"Asia/Karachi\" or \"America/New_York\". " +
        "Convert a city or country to its IANA zone before calling. Leave it out for UTC.",
    ),
});

const GetTimeOutput = z.object({
  timezone: z.string().describe("The IANA time zone used."),
  localTime: z.string().describe("Local date and time in that zone, as YYYY-MM-DD HH:mm:ss (24-hour)."),
  utcOffset: z.string().describe("The zone's offset from UTC right now, for example \"GMT+05:00\"."),
  utcIso: z.string().describe("The same moment in UTC, in ISO 8601."),
});

// Builds "YYYY-MM-DD HH:mm:ss" and the UTC offset for a moment in a given zone.
function formatInZone(now: Date, timeZone: string): { localTime: string; utcOffset: string } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
    timeZoneName: "longOffset",
  }).formatToParts(now);

  const part = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((p) => p.type === type)?.value ?? "";

  return {
    localTime: `${part("year")}-${part("month")}-${part("day")} ${part("hour")}:${part("minute")}:${part("second")}`,
    // UTC itself formats as plain "GMT", so spell out the zero offset.
    utcOffset: part("timeZoneName") === "GMT" ? "GMT+00:00" : part("timeZoneName"),
  };
}

export function registerGetTime(server: McpServer): void {
  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Returns the current date and time, either in UTC or in a given IANA time zone. Use it whenever " +
        "the user asks what time or date it is, here or somewhere else (for a city, find its IANA zone first, " +
        "for example Lahore is \"Asia/Karachi\").",
      inputSchema: GetTimeInput,
      outputSchema: GetTimeOutput,
      // Reads the clock only. Not idempotent: each call returns a later time.
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ timezone }) => {
      const zone = timezone ?? "UTC";
      const now = new Date();
      const output = { timezone: zone, ...formatInZone(now, zone), utcIso: now.toISOString() };
      return {
        content: [
          { type: "text", text: `It is ${output.localTime} in ${output.timezone} (${output.utcOffset}).` },
        ],
        structuredContent: output,
      };
    },
  );
}
