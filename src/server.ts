/** The MCP server instance every tool module registers on. */
import { McpServer, type RegisteredTool, type ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { AnySchema, ZodRawShapeCompat } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

/**
 * An McpServer whose tools reject unknown arguments ("Unrecognized key: processs") instead of
 * dropping them, so a misspelled filter can't turn into an unfiltered query. The advertised JSON
 * schema says `additionalProperties: false` too.
 *
 * The SDK turns a raw input shape into a (key-stripping) object schema when the tool is registered;
 * this swaps that schema for a strict one with the same shape. The arguments a handler gets are
 * unchanged, so the tool modules keep registering raw shapes.
 */
class StrictMcpServer extends McpServer {
  override registerTool<
    OutputArgs extends ZodRawShapeCompat | AnySchema,
    InputArgs extends undefined | ZodRawShapeCompat | AnySchema = undefined,
  >(
    name: string,
    config: {
      title?: string;
      description?: string;
      inputSchema?: InputArgs;
      outputSchema?: OutputArgs;
      annotations?: ToolAnnotations;
      _meta?: Record<string, unknown>;
    },
    cb: ToolCallback<InputArgs>,
  ): RegisteredTool {
    const tool = super.registerTool(name, config, cb);
    if (tool.inputSchema instanceof z.core.$ZodObject) tool.inputSchema = z.strictObject(tool.inputSchema._zod.def.shape);
    return tool;
  }
}

export const server: McpServer = new StrictMcpServer({ name: "console-mcp", version: "1.4.0" });
