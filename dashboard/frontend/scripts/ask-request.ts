// Writes the system prompt and tools the server sends a hosted model: `npm run ask-request`.
import { writeFileSync } from "node:fs";
import { hostedRequest } from "../src/askSpec";

writeFileSync(new URL("../../src/ask_request.json", import.meta.url), `${JSON.stringify(hostedRequest(), null, 2)}\n`);
