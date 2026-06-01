#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { marked } from "marked";
import express, { type Request, type Response } from "express";

const WP_URL = process.env.WP_URL?.replace(/\/$/, "");
const WP_USER = process.env.WP_USER;
const WP_APP_PASSWORD = process.env.WP_APP_PASSWORD;

if (!WP_URL || !WP_USER || !WP_APP_PASSWORD) {
  console.error("Missing required env: WP_URL, WP_USER, WP_APP_PASSWORD");
  process.exit(1);
}

const authHeader =
  "Basic " + Buffer.from(`${WP_USER}:${WP_APP_PASSWORD}`).toString("base64");

function createServer() {
  const server = new Server(
    { name: "wordpress-poster", version: "0.1.0" },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: "create_post",
        description:
          "Create a WordPress post. Content supports markdown (auto-converted to HTML) or raw HTML via content_format.",
        inputSchema: {
          type: "object",
          required: ["title", "content"],
          properties: {
            title: { type: "string" },
            content: {
              type: "string",
              description:
                "Post body — markdown by default, or HTML if content_format='html'",
            },
            content_format: {
              type: "string",
              enum: ["markdown", "html"],
              default: "markdown",
            },
            status: {
              type: "string",
              enum: ["draft", "publish", "pending", "private", "future"],
              default: "draft",
            },
            excerpt: { type: "string" },
            slug: { type: "string" },
            categories: {
              type: "array",
              items: { type: "number" },
              description: "Category IDs",
            },
            tags: {
              type: "array",
              items: { type: "number" },
              description: "Tag IDs",
            },
            featured_media: {
              type: "number",
              description: "Media ID for featured image (from upload_media)",
            },
            date: {
              type: "string",
              description: "Publish date in ISO 8601 (for status=future)",
            },
          },
        },
      },
      {
        name: "upload_media",
        description:
          "Upload an image to the WordPress media library. Provide either source_url (HTTP) or base64_data.",
        inputSchema: {
          type: "object",
          required: ["filename"],
          properties: {
            filename: {
              type: "string",
              description: "e.g. featured-image.jpg",
            },
            source_url: {
              type: "string",
              description: "HTTP(S) URL to fetch image from",
            },
            base64_data: {
              type: "string",
              description: "base64-encoded image bytes (no data URI prefix)",
            },
            mime_type: {
              type: "string",
              description: "e.g. image/jpeg, image/png, image/webp",
              default: "image/jpeg",
            },
            title: { type: "string" },
            alt_text: { type: "string" },
            caption: { type: "string" },
          },
        },
      },
    ],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const { name, arguments: args } = req.params;
    try {
      if (name === "create_post")
        return await createPost(args as unknown as CreatePostArgs);
      if (name === "upload_media")
        return await uploadMedia(args as unknown as UploadMediaArgs);
      throw new Error(`Unknown tool: ${name}`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        content: [{ type: "text", text: `Error: ${message}` }],
        isError: true,
      };
    }
  });

  return server;
}

interface CreatePostArgs {
  title: string;
  content: string;
  content_format?: "markdown" | "html";
  status?: "draft" | "publish" | "pending" | "private" | "future";
  excerpt?: string;
  slug?: string;
  categories?: number[];
  tags?: number[];
  featured_media?: number;
  date?: string;
}

async function createPost(args: CreatePostArgs) {
  const format = args.content_format ?? "markdown";
  const htmlContent =
    format === "markdown" ? await marked.parse(args.content) : args.content;

  const body: Record<string, unknown> = {
    title: args.title,
    content: htmlContent,
    status: args.status ?? "draft",
  };
  if (args.excerpt) body.excerpt = args.excerpt;
  if (args.slug) body.slug = args.slug;
  if (args.categories) body.categories = args.categories;
  if (args.tags) body.tags = args.tags;
  if (args.featured_media) body.featured_media = args.featured_media;
  if (args.date) body.date = args.date;

  const res = await fetch(`${WP_URL}/wp-json/wp/v2/posts`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: authHeader,
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    throw new Error(`WP API ${res.status}: ${await res.text()}`);
  }

  const post = (await res.json()) as {
    id: number;
    status: string;
    link: string;
  };
  return {
    content: [
      {
        type: "text",
        text: `Post created (id=${post.id}, status=${post.status})\nURL: ${post.link}`,
      },
    ],
  };
}

interface UploadMediaArgs {
  filename: string;
  source_url?: string;
  base64_data?: string;
  mime_type?: string;
  title?: string;
  alt_text?: string;
  caption?: string;
}

async function uploadMedia(args: UploadMediaArgs) {
  const mimeType = args.mime_type ?? "image/jpeg";
  let data: ArrayBuffer;

  if (args.source_url) {
    const r = await fetch(args.source_url);
    if (!r.ok) throw new Error(`Fetch ${args.source_url} failed: ${r.status}`);
    data = await r.arrayBuffer();
  } else if (args.base64_data) {
    const buf = Buffer.from(args.base64_data, "base64");
    const copy = new ArrayBuffer(buf.byteLength);
    new Uint8Array(copy).set(buf);
    data = copy;
  } else {
    throw new Error("Either source_url or base64_data is required");
  }

  const uploadRes = await fetch(`${WP_URL}/wp-json/wp/v2/media`, {
    method: "POST",
    headers: {
      Authorization: authHeader,
      "Content-Type": mimeType,
      "Content-Disposition": `attachment; filename="${args.filename}"`,
    },
    body: data,
  });

  if (!uploadRes.ok) {
    throw new Error(`WP API ${uploadRes.status}: ${await uploadRes.text()}`);
  }

  const media = (await uploadRes.json()) as {
    id: number;
    source_url: string;
  };

  if (args.title || args.alt_text || args.caption) {
    const patch: Record<string, unknown> = {};
    if (args.title) patch.title = args.title;
    if (args.alt_text) patch.alt_text = args.alt_text;
    if (args.caption) patch.caption = args.caption;
    await fetch(`${WP_URL}/wp-json/wp/v2/media/${media.id}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: authHeader,
      },
      body: JSON.stringify(patch),
    });
  }

  return {
    content: [
      {
        type: "text",
        text: `Media uploaded (id=${media.id})\nURL: ${media.source_url}\nUse featured_media=${media.id} when calling create_post.`,
      },
    ],
  };
}

const mode = process.env.MCP_TRANSPORT ?? "stdio";

if (mode === "http") {
  const PORT = parseInt(process.env.PORT ?? "3000", 10);
  const MCP_AUTH_TOKEN = process.env.MCP_AUTH_TOKEN;

  if (!MCP_AUTH_TOKEN) {
    console.error("HTTP mode requires MCP_AUTH_TOKEN env var");
    process.exit(1);
  }

  const app = express();
  app.use(express.json({ limit: "20mb" }));

  app.get("/health", (_req, res) => {
    res.json({ status: "ok" });
  });

  app.all("/mcp", async (req: Request, res: Response) => {
    if (req.headers.authorization !== `Bearer ${MCP_AUTH_TOKEN}`) {
      res.status(401).json({ error: "unauthorized" });
      return;
    }

    try {
      const server = createServer();
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
      });
      res.on("close", () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      console.error("MCP request error:", err);
      if (!res.headersSent) {
        res.status(500).json({ error: "internal error" });
      }
    }
  });

  app.listen(PORT, () => {
    console.log(
      `[mcp-wordpress-poster] HTTP on :${PORT}, WP=${WP_URL}`
    );
  });
} else {
  const server = createServer();
  const stdio = new StdioServerTransport();
  await server.connect(stdio);
  console.error(`[mcp-wordpress-poster] stdio connected to ${WP_URL}`);
}
