import { existsSync, mkdirSync } from "fs";
import { join } from "path";
import { router } from "./router";

const config = await Bun.file("config.json").json();

// Ensure data directory exists
if (!existsSync(config.dataPath)) {
  mkdirSync(config.dataPath, { recursive: true });
}
if (!existsSync(join(config.dataPath, "buckets"))) {
  mkdirSync(join(config.dataPath, "buckets"), { recursive: true });
}

const server = Bun.serve({
  port: config.port,
  async fetch(req) {
    const url = new URL(req.url);
    console.log(`${req.method} ${url.pathname}`);
    
    try {
      return await router(req, config);
    } catch (error) {
      console.error("Error:", error);
      return new Response(
        `<?xml version="1.0"?>
<Error>
  <Code>InternalError</Code>
  <Message>${error.message}</Message>
</Error>`,
        {
          status: 500,
          headers: { "Content-Type": "application/xml" }
        }
      );
    }
  }
});

console.log(`S3-compatible server running on http://localhost:${server.port}`);
