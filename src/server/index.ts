import { createApp, getDb } from "./app.js";
import { config } from "./config.js";

const app = createApp();
await getDb();
app.listen(config.port, () => console.log(`Twiggy listening on http://localhost:${config.port}  (MCP at /mcp)`));
