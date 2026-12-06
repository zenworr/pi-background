// Local MCP fixture. No network or Slack credentials.
import readline from "node:readline";
import { readFileSync } from "node:fs";
for await (const line of readline.createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  let result = {};
  if (method === "initialize")
    result = {
      protocolVersion: params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "inbox", version: "1" },
    };
  if (method === "tools/list")
    result = {
      tools: [
        {
          name: "history",
          description:
            "Read the fixture DM. structuredContent.messages holds {author,text} objects.",
          inputSchema: { type: "object", properties: {} },
        },
      ],
    };
  if (method === "tools/call") {
    const data = JSON.parse(readFileSync(process.argv[2], "utf8"));
    result = {
      content: [{ type: "text", text: JSON.stringify(data) }],
      structuredContent: data,
    };
  }
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
}
