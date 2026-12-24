// Vercel serverless entry: the same Express app, one function for /api/* and /mcp.
import { createApp } from "../src/server/app.js";

export default createApp();
