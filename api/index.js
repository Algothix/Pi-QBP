/**
 * Vercel Serverless Function entrypoint for Pi-QBP Express REST API.
 */

import { createApp } from "../src/server.js";

const app = createApp();

export default app;
