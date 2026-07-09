import './client.js'; // validates PRICEMPIRE_API_KEY is set before anything else runs
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createServer } from './server.js';

async function main() {
    const server = createServer();
    const transport = new StdioServerTransport();
    await server.connect(transport);
    // eslint-disable-next-line no-console
    console.error('[pricempire-mcp] Server running on stdio.');
}

main().catch((err) => {
    // eslint-disable-next-line no-console
    console.error('[pricempire-mcp] Fatal error:', err);
    process.exit(1);
});
