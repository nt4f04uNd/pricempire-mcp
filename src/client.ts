import { fileURLToPath } from 'node:url';
import path from 'node:path';
import dotenv from 'dotenv';
import { PricempireClient, TRADER_PROVIDER_KEYS } from '@pricempire/api';
import type { TraderProviderKey } from '@pricempire/api';

// Load .env from the project root (next to package.json), regardless of the process's
// current working directory. This matters because MCP clients often spawn `node dist/index.js`
// with an unrelated cwd, which would otherwise cause dotenv's default cwd-relative lookup to
// silently miss the .env file.
const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '..', '.env') });

const apiKey = process.env.PRICEMPIRE_API_KEY;

if (!apiKey) {
    // eslint-disable-next-line no-console
    console.error(
        '[pricempire-mcp] Missing PRICEMPIRE_API_KEY environment variable. ' +
            'Create a .env file (see .env.example) with your Pricempire API key from https://pricempire.com/, ' +
            'or set PRICEMPIRE_API_KEY in the environment before starting the server.',
    );
    process.exit(1);
}

/** Shared Pricempire API client used by all tools. */
export const pricempireClient = new PricempireClient({ apiKey });

/** Default currency for tools that don't receive one explicitly. */
export const defaultCurrency = process.env.DEFAULT_CURRENCY || 'USD';
const providerKeySet = new Set<string>(TRADER_PROVIDER_KEYS);

function isTraderProviderKey(value: string): value is TraderProviderKey {
    return providerKeySet.has(value);
}

/** Default marketplace sources for tools that don't receive them explicitly. */
export const defaultSources = (process.env.DEFAULT_SOURCES || 'buff163,steam')
    .split(',')
    .map((s) => s.trim())
    .filter(isTraderProviderKey);

/** Optional default Steam ID, used when a tool call omits `steamId`. */
export const defaultSteamId = process.env.STEAM_ID || undefined;
