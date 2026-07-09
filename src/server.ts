import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerTools } from './tools.js';

/** Build and configure the Pricempire MCP server instance (tools registered, not yet connected). */
export function createServer(): McpServer {
    const server = new McpServer({
        name: 'pricempire-mcp',
        version: '0.1.0',
    });

    registerTools(server);

    return server;
}
