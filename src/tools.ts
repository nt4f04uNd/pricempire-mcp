import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { pricempireClient, defaultCurrency, defaultSources } from './client.js';
import { toToolError } from './errors.js';
import { TRADER_PROVIDER_KEYS } from '@pricempire/api';
import type { ItemPriceResponse, TraderPortfolioSummary, TraderPortfolioItem, TraderProviderKey } from '@pricempire/api';

/** The Trader API returns monetary values in cents — divide by 100 to get the real amount. */
function cents(v: number | null | undefined): number | null {
    return v != null ? Math.round(v) / 100 : null;
}

/** JSON text content helper for MCP tool results. */
function json(data: unknown) {
    return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
}

function errorResult(err: unknown) {
    const toolError = toToolError(err);
    return { ...json(toolError), isError: true };
}

function assetItemIdPromptResult(marketHashNames?: string[]) {
    const names = (marketHashNames ?? []).map((name) => name.trim()).filter(Boolean);
    const lookupUrl =
        names.length === 1
            ? `https://pricempire.com/api-data/v1/cs2skins/filter?search=${encodeURIComponent(names[0])}&page=1&limit=24&sort=price-desc&grouped=true&app=cs2`
            : null;
    const scriptQueriesLiteral =
        names.length > 0
            ? JSON.stringify(names, null, 2)
            : JSON.stringify(['PASTE EXACT MARKET_HASH_NAME HERE'], null, 2);

    return {
        ...json({
            error: true,
            kind: 'missing_asset_item_id',
            message:
                'This operation needs a concrete asset_item_id because the live Pricempire Trader API can mis-bind transactions created with only asset_id.',
            how_to_resolve:
                names.length <= 1
                    ? 'Open the lookup URL below in your normal browser where pricempire.com already works, then paste the full JSON response back here.'
                    : 'Open pricempire.com in your normal browser, run the batch console script below once, and paste the JSON output back here.',
            lookup_url: lookupUrl,
            browser_console_script:
                names.length > 1
                    ? [
                          '(async () => {',
                          `  const queries = ${scriptQueriesLiteral};`,
                          '  const out = [];',
                          '',
                          '  for (const query of queries) {',
                          '    const url =',
                          '      `https://pricempire.com/api-data/v1/cs2skins/filter?search=${encodeURIComponent(query)}` +',
                          "      '&page=1&limit=24&sort=price-desc&grouped=true&app=cs2';",
                          '',
                          '    const res = await fetch(url, {',
                          "      headers: { accept: '*/*', 'x-foo': 'undefined' },",
                          "      credentials: 'include',",
                          '    });',
                          '',
                          '    const json = await res.json();',
                          '',
                          '    for (const group of json.data ?? []) {',
                          '      for (const item of group.items ?? []) {',
                          '        if (item.market_hash_name === query) {',
                          '          out.push({',
                          '            query,',
                          '            asset_id: group.asset_id,',
                          '            asset_item_id: item.asset_item_id,',
                          '            market_hash_name: item.market_hash_name,',
                          '          });',
                          '        }',
                          '      }',
                          '    }',
                          '  }',
                          '',
                          '  console.log(JSON.stringify(out, null, 2));',
                          '})();',
                      ].join('\n')
                    : null,
            note:
                'From that JSON, the top-level group contains asset_id and the matching items[] entry contains asset_item_id. When you retry trader_add_transaction, pass transaction prices in cents (for example 0.70 USD -> 70).',
            requested_market_hash_names: names,
        }),
        isError: true,
    };
}

type TransactionCarrier = {
    items?: Array<{
        portfolio_transactions?: Array<{
            id?: number;
            type?: string;
            quantity?: number;
            price?: string | number;
            purchase_date?: string;
            created_at?: string;
        }>;
    }>;
};

const currencySchema = z
    .string()
    .optional()
    .describe('Currency code (e.g. "USD", "EUR"). Defaults to the server-configured DEFAULT_CURRENCY.');
const requiredCurrencySchema = z.string().describe('Currency code (e.g. "USD", "EUR").');
const providerKeySchema = z.enum(TRADER_PROVIDER_KEYS).describe('Marketplace provider key.');
const sourcesSchema = z
    .array(providerKeySchema)
    .optional()
    .describe(
        'Marketplace source keys to price against (e.g. "buff163", "steam", "csfloat", "skinport"). ' +
            'Defaults to the server-configured DEFAULT_SOURCES.',
    );
const portfolioSchema = z
    .string()
    .optional()
    .describe(
        'Name or slug of a specific Pricempire trader portfolio to use, for accounts with multiple portfolios ' +
            '(e.g. "Main portfolio"). Omit to use all portfolios on the account combined.',
    );
const portfolioSlugSchema = z.string().describe('Portfolio slug, e.g. "main-portfolio".');
const portfolioIdSchema = z.number().int().positive().describe('Numeric portfolio ID.');
const transactionIdSchema = z.number().int().positive().describe('Numeric transaction ID.');
const appIdSchema = z.number().int().positive().optional().describe('Steam app ID. Defaults to 730 (CS2).');
const traderTrendPeriodSchema = z
    .enum(['1d', '7d', '30d', '90d'])
    .optional()
    .describe('Time period for trader market movers. Defaults to "7d".');
const traderNotificationMethodSchema = z.enum(['email', 'push', 'any']);
const traderPriceAlertTypeSchema = z.enum(['below', 'above', 'change']);
const traderTransactionTypeSchema = z.enum(['buy', 'sell']);
const traderSourcesSchema = z
    .array(z.enum(['buff163', 'skins']))
    .optional()
    .describe('Trader-tier price sources. Only "buff163" and "skins" are accepted.');

function withDefaultSources(sources?: TraderProviderKey[]): TraderProviderKey[] {
    return sources && sources.length > 0 ? sources : defaultSources;
}

function findCreatedTransactionId(
    response: TransactionCarrier,
    expected: { type: string; quantity: number; price: number; date: string },
): number | null {
    const candidates =
        response.items?.flatMap((item) =>
            (item.portfolio_transactions ?? []).map((tx) => ({
                id: tx.id ?? null,
                type: tx.type ?? null,
                quantity: tx.quantity ?? null,
                price: typeof tx.price === 'string' ? Number(tx.price) : (tx.price ?? null),
                purchase_date: tx.purchase_date ?? null,
                created_at: tx.created_at ?? null,
            })),
        ) ?? [];

    const exact = candidates.filter(
        (tx) =>
            tx.id != null &&
            tx.type === expected.type &&
            tx.quantity === expected.quantity &&
            tx.price === expected.price &&
            tx.purchase_date === expected.date,
    );
    if (exact.length > 0) return exact.sort((a, b) => (b.id ?? 0) - (a.id ?? 0))[0].id;

    const fallback = candidates.filter(
        (tx) =>
            tx.id != null &&
            tx.type === expected.type &&
            tx.quantity === expected.quantity &&
            tx.price === expected.price,
    );
    if (fallback.length > 0) return fallback.sort((a, b) => (b.id ?? 0) - (a.id ?? 0))[0].id;

    return null;
}

/**
 * Resolve which portfolio(s) a tool call should operate on: matches `portfolioFilter`
 * case-insensitively against portfolio name or slug, or returns all portfolios if omitted.
 */
function selectPortfolios(all: TraderPortfolioSummary[], portfolioFilter?: string): TraderPortfolioSummary[] {
    if (!portfolioFilter) return all;
    const needle = portfolioFilter.trim().toLowerCase();
    const exact = all.filter((p) => p.name.toLowerCase() === needle || p.slug.toLowerCase() === needle);
    if (exact.length > 0) return exact;
    return all.filter((p) => p.name.toLowerCase().includes(needle));
}

/** A flattened, per-item view combining a portfolio item with its owning portfolio's name. */
function flattenItem(portfolioName: string, portfolioSlug: string, item: TraderPortfolioItem) {
    const prices =
        (item.prices as Array<{ meta?: { float?: string; seed?: number; stickers?: unknown[] }; provider_key?: string }> | undefined) ??
        [];
    const bestPrice = prices[0];
    const asset = item.asset as { type?: string } | undefined;

    return {
        portfolio: portfolioName,
        portfolioSlug,
        market_hash_name: item.market_hash_name,
        category: asset?.type ?? 'unknown',
        holdings: item.stats?.holdings ?? 0,
        currentPrice: cents(item.currentPrice),
        currentValue: cents(item.stats?.currentValue),
        avgBuyPrice: cents(item.stats?.avgBuyPrice),
        totalInvested: cents(item.stats?.totalInvested),
        unrealizedPL: cents(item.stats?.unrealizedPL),
        roi: item.stats?.roi ?? null,
        float: bestPrice?.meta?.float ? Number(bestPrice.meta.float) : null,
        paintSeed: bestPrice?.meta?.seed ?? null,
        stickers: bestPrice?.meta?.stickers ?? [],
        priceSource: bestPrice?.provider_key ?? null,
    };
}

/**
 * Fetch and flatten items across the portfolio(s) selected by an optional name/slug filter.
 * Returns the matched portfolio summaries plus a flattened item list tagged with their
 * owning portfolio's name.
 */
async function fetchSelectedPortfolioItems(portfolioFilter?: string) {
    const all = await pricempireClient.v4.trader.getPortfolios();
    const selected = selectPortfolios(all, portfolioFilter);

    if (portfolioFilter && selected.length === 0) {
        throw Object.assign(new Error(`No portfolio found matching "${portfolioFilter}".`), {
            response: { status: 404 },
        });
    }

    const details = await Promise.all(selected.map((p) => pricempireClient.v4.trader.getPortfolioDetails(p.slug)));
    const items = details.flatMap((detail, i) =>
        detail.items.map((item) => flattenItem(selected[i].name, selected[i].slug, item)),
    );

    return { selected, items };
}

export function registerTools(server: McpServer): void {
    server.registerTool(
        'v3_get_all_items',
        {
            title: 'V3 get all items',
            description: 'Raw JS-client parity for `v3.getAllItems()`: fetch all item prices from the Pricempire v3 API.',
            inputSchema: {
                currency: currencySchema,
                sources: sourcesSchema,
                appId: appIdSchema,
                marketcap: z.boolean().optional().describe('Whether to include marketcap fields. Defaults to false.'),
            },
        },
        async ({ currency, sources, appId, marketcap }) => {
            try {
                const data = await pricempireClient.v3.getAllItems({
                    currency: currency ?? defaultCurrency,
                    sources: sources ?? defaultSources,
                    appId: appId ?? 730,
                    marketcap: marketcap ?? false,
                });
                return json(data);
            } catch (err) {
                return errorResult(err);
            }
        },
    );

    server.registerTool(
        'v3_get_basic_data',
        {
            title: 'V3 get basic data',
            description: 'Raw JS-client parity for `v3.getBasicData()`: fetch basic item metadata from Pricempire v3.',
            inputSchema: {
                appId: appIdSchema,
            },
        },
        async ({ appId }) => {
            try {
                return json(await pricempireClient.v3.getBasicData(appId ?? 730));
            } catch (err) {
                return errorResult(err);
            }
        },
    );

    server.registerTool(
        'v3_get_advanced_data',
        {
            title: 'V3 get advanced data',
            description:
                'Raw JS-client parity for `v3.getAdvancedData()`: fetch advanced item data from Pricempire v3 (enterprise tier).',
            inputSchema: {
                appId: appIdSchema,
            },
        },
        async ({ appId }) => {
            try {
                return json(await pricempireClient.v3.getAdvancedData(appId ?? 730));
            } catch (err) {
                return errorResult(err);
            }
        },
    );

    server.registerTool(
        'v3_get_inventory',
        {
            title: 'V3 get inventory',
            description: 'Raw JS-client parity for `v3.getInventory()`: fetch a public Steam inventory priced across sources.',
            inputSchema: {
                steamId: z.string().describe('Steam ID64 to inspect.'),
                sources: z.array(z.string()).min(1).describe('One or more marketplace sources.'),
                currency: currencySchema,
                appId: appIdSchema,
                sparkline: z.boolean().optional().describe('Whether to include sparkline data. Defaults to false.'),
                cached: z.boolean().optional().describe('Whether to allow cached responses. Defaults to false.'),
            },
        },
        async ({ steamId, sources, currency, appId, sparkline, cached }) => {
            try {
                return json(
                    await pricempireClient.v3.getInventory({
                        steamId,
                        sources,
                        currency: currency ?? defaultCurrency,
                        appId: appId ?? 730,
                        sparkline: sparkline ?? false,
                        cached: cached ?? false,
                    }),
                );
            } catch (err) {
                return errorResult(err);
            }
        },
    );

    server.registerTool(
        'v3_get_structured_items',
        {
            title: 'V3 get structured items',
            description: 'Raw JS-client parity for `v3.getStructuredItems()`: fetch structured item catalog pages.',
            inputSchema: {
                appId: appIdSchema,
                limit: z.number().int().positive().optional().describe('Page size. Defaults to 1000000.'),
                page: z.number().int().positive().optional().describe('Page number. Defaults to 1.'),
            },
        },
        async ({ appId, limit, page }) => {
            try {
                return json(
                    await pricempireClient.v3.getStructuredItems({
                        appId: appId ?? 730,
                        limit: limit ?? 1000000,
                        page: page ?? 1,
                    }),
                );
            } catch (err) {
                return errorResult(err);
            }
        },
    );

    server.registerTool(
        'v3_get_item_ids',
        {
            title: 'V3 get item IDs',
            description: 'Raw JS-client parity for `v3.getItemIds()`: fetch provider IDs such as Buff IDs.',
            inputSchema: {
                key: z.string().optional().describe('ID key type, e.g. "buffId". Defaults to "buffId".'),
                appId: appIdSchema,
            },
        },
        async ({ key, appId }) => {
            try {
                return json(await pricempireClient.v3.getItemIds(key ?? 'buffId', appId ?? 730));
            } catch (err) {
                return errorResult(err);
            }
        },
    );

    server.registerTool(
        'v3_get_self_inventory',
        {
            title: 'V3 get self inventory',
            description: 'Raw JS-client parity for `v3.getSelfInventory()`: fetch the authenticated account inventory.',
            inputSchema: {
                currency: requiredCurrencySchema,
            },
        },
        async ({ currency }) => {
            try {
                return json(await pricempireClient.v3.getSelfInventory(currency));
            } catch (err) {
                return errorResult(err);
            }
        },
    );

    server.registerTool(
        'v4_get_prices',
        {
            title: 'V4 get prices',
            description: 'Raw JS-client parity for `v4.getPrices()`: fetch paid-tier item prices across marketplaces.',
            inputSchema: {
                currency: currencySchema,
                sources: sourcesSchema,
                app_id: appIdSchema,
                avg: z.boolean().optional().describe('Whether to include average fields. Defaults to false.'),
                inflation_threshold: z
                    .number()
                    .optional()
                    .describe('Inflation threshold percentage. Defaults to 30.'),
                metas: z.array(z.string()).optional().describe('Requested meta fields.'),
            },
        },
        async ({ currency, sources, app_id, avg, inflation_threshold, metas }) => {
            try {
                return json(
                    await pricempireClient.v4.getPrices({
                        currency: currency ?? defaultCurrency,
                        sources: withDefaultSources(sources),
                        app_id: app_id ?? 730,
                        avg: avg ?? false,
                        inflation_threshold: inflation_threshold ?? 30,
                        metas: metas ?? [],
                    }),
                );
            } catch (err) {
                return errorResult(err);
            }
        },
    );

    server.registerTool(
        'v4_get_item_metas',
        {
            title: 'V4 get item metas',
            description: 'Raw JS-client parity for `v4.getItemMetas()`: fetch the list of supported item metadata fields.',
            inputSchema: {},
        },
        async () => {
            try {
                return json(await pricempireClient.v4.getItemMetas());
            } catch (err) {
                return errorResult(err);
            }
        },
    );

    server.registerTool(
        'v4_get_items',
        {
            title: 'V4 get items',
            description: 'Raw JS-client parity for `v4.getItems()`: fetch the paid-tier item catalog.',
            inputSchema: {
                language: z.string().optional().describe('Language code. Defaults to "en".'),
            },
        },
        async ({ language }) => {
            try {
                return json(await pricempireClient.v4.getItems({ language: language ?? 'en' }));
            } catch (err) {
                return errorResult(err);
            }
        },
    );

    server.registerTool(
        'v4_get_item_images',
        {
            title: 'V4 get item images',
            description: 'Raw JS-client parity for `v4.getItemImages()`: fetch item image URLs.',
            inputSchema: {},
        },
        async () => {
            try {
                return json(await pricempireClient.v4.getItemImages());
            } catch (err) {
                return errorResult(err);
            }
        },
    );

    server.registerTool(
        'trader_get_portfolios',
        {
            title: 'Trader get portfolios',
            description: 'Raw JS-client parity for `v4.trader.getPortfolios()`: list all authenticated portfolios.',
            inputSchema: {},
        },
        async () => {
            try {
                return json(await pricempireClient.v4.trader.getPortfolios());
            } catch (err) {
                return errorResult(err);
            }
        },
    );

    server.registerTool(
        'trader_create_portfolio',
        {
            title: 'Trader create portfolio',
            description: 'Raw JS-client parity for `v4.trader.createPortfolio()`: create a new portfolio.',
            inputSchema: {
                name: z.string().min(1).max(100).describe('Portfolio name.'),
                description: z.string().max(500).optional().describe('Optional portfolio description.'),
                provider_key: providerKeySchema.describe('Portfolio price provider key required by the live Trader API.'),
            },
        },
        async ({ name, description, provider_key }) => {
            try {
                return json(await pricempireClient.v4.trader.createPortfolio({ name, description, provider_key }));
            } catch (err) {
                return errorResult(err);
            }
        },
    );

    server.registerTool(
        'trader_get_portfolio_details',
        {
            title: 'Trader get portfolio details',
            description: 'Raw JS-client parity for `v4.trader.getPortfolioDetails()`: fetch one portfolio with analytics.',
            inputSchema: {
                slug: portfolioSlugSchema,
            },
        },
        async ({ slug }) => {
            try {
                return json(await pricempireClient.v4.trader.getPortfolioDetails(slug));
            } catch (err) {
                return errorResult(err);
            }
        },
    );

    server.registerTool(
        'trader_get_portfolio_signals',
        {
            title: 'Trader get portfolio signals',
            description: 'Raw JS-client parity for `v4.trader.getPortfolioSignals()`: fetch buy/sell signals for a portfolio.',
            inputSchema: {
                slug: portfolioSlugSchema,
            },
        },
        async ({ slug }) => {
            try {
                return json(await pricempireClient.v4.trader.getPortfolioSignals(slug));
            } catch (err) {
                return errorResult(err);
            }
        },
    );

    server.registerTool(
        'trader_update_portfolio',
        {
            title: 'Trader update portfolio',
            description: 'Raw JS-client parity for `v4.trader.updatePortfolio()`: update a portfolio name or description.',
            inputSchema: {
                id: portfolioIdSchema,
                name: z.string().min(1).max(100).optional().describe('New portfolio name.'),
                description: z.string().max(500).optional().describe('New portfolio description.'),
            },
        },
        async ({ id, name, description }) => {
            try {
                return json(await pricempireClient.v4.trader.updatePortfolio(id, { name, description }));
            } catch (err) {
                return errorResult(err);
            }
        },
    );

    server.registerTool(
        'trader_delete_portfolio',
        {
            title: 'Trader delete portfolio',
            description: 'Raw JS-client parity for `v4.trader.deletePortfolio()`: delete a portfolio by numeric ID.',
            inputSchema: {
                id: portfolioIdSchema,
            },
        },
        async ({ id }) => {
            try {
                return json(await pricempireClient.v4.trader.deletePortfolio(id));
            } catch (err) {
                return errorResult(err);
            }
        },
    );

    server.registerTool(
        'trader_export_portfolio',
        {
            title: 'Trader export portfolio',
            description: 'Raw JS-client parity for `v4.trader.exportPortfolio()`: export portfolio JSON including transactions.',
            inputSchema: {
                slug: portfolioSlugSchema,
            },
        },
        async ({ slug }) => {
            try {
                return json(await pricempireClient.v4.trader.exportPortfolio(slug));
            } catch (err) {
                return errorResult(err);
            }
        },
    );

    server.registerTool(
        'trader_add_transaction',
        {
            title: 'Trader add transaction',
            description:
                'Add a buy or sell transaction to a portfolio. Because the live Trader API can mis-bind ' +
                'transactions created with only `asset_id`, this tool expects `asset_item_id` for reliable ' +
                'results and will return either a lookup URL (single item) or a batch browser-console script ' +
                '(multiple items) when it is missing. Note: the live API expects transaction prices in cents, ' +
                'so 0.70 USD must be sent as 70.',
            inputSchema: {
                slug: portfolioSlugSchema,
                asset_id: z.number().int().positive().describe('Asset ID, not market_hash_name.'),
                market_hash_name: z
                    .string()
                    .optional()
                    .describe('Optional exact market_hash_name used to prefill the asset_item_id lookup helper if needed.'),
                market_hash_names: z
                    .array(z.string())
                    .optional()
                    .describe('Optional batch of exact market_hash_name values used to generate a one-shot asset_item_id lookup script when missing.'),
                asset_item_id: z
                    .number()
                    .int()
                    .positive()
                    .optional()
                    .describe('Optional concrete asset item ID. If provided, MCP will rebind the created transaction to this item.'),
                type: traderTransactionTypeSchema,
                quantity: z.number().int().min(1).max(10000).describe('Item quantity.'),
                price: z.number().min(0).max(1000000).describe('Price per item in cents, e.g. 0.70 USD -> 70.'),
                date: z.string().describe('ISO 8601 transaction timestamp.'),
            },
        },
        async ({ slug, asset_id, market_hash_name, market_hash_names, asset_item_id, type, quantity, price, date }) => {
            try {
                if (!asset_item_id) {
                    const requestedNames = market_hash_names?.length ? market_hash_names : market_hash_name ? [market_hash_name] : undefined;
                    return assetItemIdPromptResult(requestedNames);
                }

                const created = await pricempireClient.v4.trader.addTransaction(slug, { asset_id, type, quantity, price, date });

                const transactionId = findCreatedTransactionId(created as TransactionCarrier, { type, quantity, price, date });
                if (!transactionId) {
                    return {
                        ...json({
                            created,
                            autoRebind: {
                                attempted: true,
                                success: false,
                                reason: 'Could not identify the created transaction id from the API response.',
                                asset_item_id,
                            },
                            next_step:
                                'If you need to retry, re-run trader_add_transaction with both asset_id and asset_item_id.',
                        }),
                        isError: true,
                    };
                }

                const updated = await pricempireClient.v4.trader.updateTransaction(slug, transactionId, { asset_item_id });
                return json({
                    created,
                    autoRebind: {
                        attempted: true,
                        success: true,
                        transactionId,
                        asset_item_id,
                    },
                    updated,
                });
            } catch (err) {
                return errorResult(err);
            }
        },
    );

    server.registerTool(
        'trader_update_transaction',
        {
            title: 'Trader update transaction',
            description: 'Raw JS-client parity for `v4.trader.updateTransaction()`: update a portfolio transaction.',
            inputSchema: {
                slug: portfolioSlugSchema,
                transactionId: transactionIdSchema,
                asset_item_id: z.number().int().positive().optional().describe('Concrete asset item ID to assign to the transaction.'),
                type: traderTransactionTypeSchema.optional(),
                quantity: z.number().int().min(1).max(10000).optional().describe('Updated item quantity.'),
                price: z.number().min(0).max(1000000).optional().describe('Updated price per item in cents, e.g. 0.70 USD -> 70.'),
                date: z.string().optional().describe('Updated ISO 8601 transaction timestamp.'),
            },
        },
        async ({ slug, transactionId, asset_item_id, type, quantity, price, date }) => {
            try {
                return json(
                    await pricempireClient.v4.trader.updateTransaction(slug, transactionId, {
                        asset_item_id,
                        type,
                        quantity,
                        price,
                        date,
                    }),
                );
            } catch (err) {
                return errorResult(err);
            }
        },
    );

    server.registerTool(
        'trader_delete_transaction',
        {
            title: 'Trader delete transaction',
            description: 'Raw JS-client parity for `v4.trader.deleteTransaction()`: delete a portfolio transaction.',
            inputSchema: {
                slug: portfolioSlugSchema,
                transactionId: transactionIdSchema,
            },
        },
        async ({ slug, transactionId }) => {
            try {
                return json(await pricempireClient.v4.trader.deleteTransaction(slug, transactionId));
            } catch (err) {
                return errorResult(err);
            }
        },
    );

    server.registerTool(
        'trader_get_price_alerts',
        {
            title: 'Trader get price alerts',
            description: 'Raw JS-client parity for `v4.trader.getPriceAlerts()`: list all authenticated price alerts.',
            inputSchema: {},
        },
        async () => {
            try {
                return json(await pricempireClient.v4.trader.getPriceAlerts());
            } catch (err) {
                return errorResult(err);
            }
        },
    );

    server.registerTool(
        'trader_create_price_alert',
        {
            title: 'Trader create price alert',
            description: 'Raw JS-client parity for `v4.trader.createPriceAlert()`: create a price alert.',
            inputSchema: {
                asset_item_id: z.number().int().positive().describe('Asset item ID to monitor.'),
                type: traderPriceAlertTypeSchema,
                target_price: z.number().optional().describe('Target price in USD for below/above alerts.'),
                percentage_change: z.number().optional().describe('Percentage change threshold for change alerts.'),
                provider_key: providerKeySchema,
                notification_method: traderNotificationMethodSchema,
                notes: z.string().optional().describe('Optional notes.'),
            },
        },
        async ({ asset_item_id, type, target_price, percentage_change, provider_key, notification_method, notes }) => {
            try {
                return json(
                    await pricempireClient.v4.trader.createPriceAlert({
                        asset_item_id,
                        type,
                        target_price,
                        percentage_change,
                        provider_key,
                        notification_method,
                        notes,
                    }),
                );
            } catch (err) {
                return errorResult(err);
            }
        },
    );

    server.registerTool(
        'trader_update_price_alert',
        {
            title: 'Trader update price alert',
            description: 'Raw JS-client parity for `v4.trader.updatePriceAlert()`: update an existing price alert.',
            inputSchema: {
                id: z.number().int().positive().describe('Price alert ID.'),
                type: traderPriceAlertTypeSchema.optional(),
                target_price: z.number().optional().describe('Updated target price in USD.'),
                is_active: z.boolean().optional().describe('Whether the alert should be active.'),
            },
        },
        async ({ id, type, target_price, is_active }) => {
            try {
                return json(await pricempireClient.v4.trader.updatePriceAlert(id, { type, target_price, is_active }));
            } catch (err) {
                return errorResult(err);
            }
        },
    );

    server.registerTool(
        'trader_delete_price_alert',
        {
            title: 'Trader delete price alert',
            description: 'Raw JS-client parity for `v4.trader.deletePriceAlert()`: delete a price alert.',
            inputSchema: {
                id: z.number().int().positive().describe('Price alert ID.'),
            },
        },
        async ({ id }) => {
            try {
                return json(await pricempireClient.v4.trader.deletePriceAlert(id));
            } catch (err) {
                return errorResult(err);
            }
        },
    );

    server.registerTool(
        'trader_get_trending_items',
        {
            title: 'Trader get trending items',
            description: 'Raw JS-client parity for `v4.trader.getTrendingItems()`: fetch top rising items.',
            inputSchema: {
                period: traderTrendPeriodSchema,
                limit: z.number().int().positive().optional().describe('Maximum number of items. Defaults to 100.'),
            },
        },
        async ({ period, limit }) => {
            try {
                return json(await pricempireClient.v4.trader.getTrendingItems(period ?? '7d', limit ?? 100));
            } catch (err) {
                return errorResult(err);
            }
        },
    );

    server.registerTool(
        'trader_get_declining_items',
        {
            title: 'Trader get declining items',
            description: 'Raw JS-client parity for `v4.trader.getDecliningItems()`: fetch top falling items.',
            inputSchema: {
                period: traderTrendPeriodSchema,
                limit: z.number().int().positive().optional().describe('Maximum number of items. Defaults to 100.'),
            },
        },
        async ({ period, limit }) => {
            try {
                return json(await pricempireClient.v4.trader.getDecliningItems(period ?? '7d', limit ?? 100));
            } catch (err) {
                return errorResult(err);
            }
        },
    );

    server.registerTool(
        'trader_get_insights',
        {
            title: 'Trader get insights',
            description: 'Raw JS-client parity for `v4.trader.getInsights()`: browse curated market insight buckets.',
            inputSchema: {
                page: z.number().int().positive().optional().describe('Page number.'),
                limit: z.number().int().positive().optional().describe('Page size.'),
                search: z.string().optional().describe('Search query.'),
                category: z.string().optional().describe('Insight category filter.'),
                sort: z
                    .enum(['views', 'avg_change_1d', 'avg_change_7d', 'avg_change_30d', 'current_price', 'total_items', 'created_at'])
                    .optional()
                    .describe('Sort field.'),
                order: z.enum(['ASC', 'DESC']).optional().describe('Sort direction.'),
            },
        },
        async ({ page, limit, search, category, sort, order }) => {
            try {
                return json(await pricempireClient.v4.trader.getInsights({ page, limit, search, category, sort, order }));
            } catch (err) {
                return errorResult(err);
            }
        },
    );

    server.registerTool(
        'trader_get_insight',
        {
            title: 'Trader get insight',
            description: 'Raw JS-client parity for `v4.trader.getInsight()`: fetch one market insight by slug.',
            inputSchema: {
                slug: z.string().describe('Insight slug.'),
            },
        },
        async ({ slug }) => {
            try {
                return json(await pricempireClient.v4.trader.getInsight(slug));
            } catch (err) {
                return errorResult(err);
            }
        },
    );

    server.registerTool(
        'trader_get_insight_chart',
        {
            title: 'Trader get insight chart',
            description: 'Raw JS-client parity for `v4.trader.getInsightChart()`: fetch historical chart data for an insight.',
            inputSchema: {
                slug: z.string().describe('Insight slug.'),
                provider: z.string().optional().describe('Optional provider key override.'),
            },
        },
        async ({ slug, provider }) => {
            try {
                return json(await pricempireClient.v4.trader.getInsightChart(slug, provider));
            } catch (err) {
                return errorResult(err);
            }
        },
    );

    server.registerTool(
        'trader_get_prices',
        {
            title: 'Trader get prices',
            description: 'Raw JS-client parity for `v4.trader.getPrices()`: fetch trader-tier item prices.',
            inputSchema: {
                sources: traderSourcesSchema,
                currency: currencySchema,
            },
        },
        async ({ sources, currency }) => {
            try {
                return json(
                    await pricempireClient.v4.trader.getPrices({
                        sources: sources ?? ['buff163', 'skins'],
                        currency: currency ?? defaultCurrency,
                    }),
                );
            } catch (err) {
                return errorResult(err);
            }
        },
    );

    server.registerTool(
        'get_portfolio_value',
        {
            title: 'Get portfolio value',
            description:
                'Get the total current value of your Pricempire trader portfolio(s): value, 24h change, item count, ' +
                'total invested, profit/loss, and ROI, per portfolio and combined. Uses the Pricempire Trader API ' +
                '(v4/trader/portfolios), tied to the account owning the configured API key. Requires a Pricempire ' +
                'trader-tier subscription.',
            inputSchema: {
                portfolio: portfolioSchema,
            },
        },
        async ({ portfolio }) => {
            try {
                const all = await pricempireClient.v4.trader.getPortfolios();
                const selected = selectPortfolios(all, portfolio);

                if (portfolio && selected.length === 0) {
                    return errorResult(
                        Object.assign(new Error(`No portfolio found matching "${portfolio}".`), {
                            response: { status: 404 },
                        }),
                    );
                }

                const totalItemCount = selected.reduce((sum, p) => sum + (p.items_count ?? 0), 0);

                return json({
                    portfolios: selected.map((p) => ({
                        name: p.name,
                        slug: p.slug,
                        currency: p.currency,
                        value: cents(p.value),
                        change24h: cents(p.change24h),
                        change24h_percentage: p.change24h_percentage,
                        itemCount: p.items_count,
                        totalInvested: cents(p.total_invested),
                        profitLoss: cents(p.profit_loss),
                        roi: p.roi,
                    })),
                    combined: {
                        totalValue: selected.reduce((sum, p) => sum + (cents(p.value) ?? 0), 0),
                        totalInvested: selected.reduce((sum, p) => sum + (cents(p.total_invested) ?? 0), 0),
                        totalProfitLoss: selected.reduce((sum, p) => sum + (cents(p.profit_loss ?? 0) ?? 0), 0),
                        itemCount: totalItemCount,
                    },
                });
            } catch (err) {
                return errorResult(err);
            }
        },
    );

    server.registerTool(
        'list_portfolio_items',
        {
            title: 'List portfolio items',
            description:
                'List the items held in your Pricempire trader portfolio(s), with per-item details (current price, ' +
                'holdings/quantity, float, paint seed, stickers, category, avg buy price, unrealized P/L, ROI), ' +
                'sorted by current value descending. Supports optional limit and min_value filters, and an optional ' +
                'portfolio name/slug filter for accounts with multiple portfolios. Useful for "what are my most ' +
                'valuable items" style questions.',
            inputSchema: {
                portfolio: portfolioSchema,
                limit: z.number().int().positive().optional().describe('Max number of items to return.'),
                min_value: z.number().optional().describe('Only include items whose current value is >= this amount.'),
            },
        },
        async ({ portfolio, limit, min_value }) => {
            try {
                const { items } = await fetchSelectedPortfolioItems(portfolio);
                let list = items;

                if (typeof min_value === 'number') {
                    list = list.filter((i) => (i.currentValue ?? -Infinity) >= min_value);
                }

                list = [...list].sort((a, b) => (b.currentValue ?? -Infinity) - (a.currentValue ?? -Infinity));

                const unpricedCount = list.filter((i) => i.currentValue === null).length;

                if (typeof limit === 'number') {
                    list = list.slice(0, limit);
                }

                return json({
                    itemCount: items.length,
                    unpricedItemCount: unpricedCount,
                    items: list,
                });
            } catch (err) {
                return errorResult(err);
            }
        },
    );

    server.registerTool(
        'get_item_prices',
        {
            title: 'Get item prices across marketplaces',
            description:
                'Get current prices for one or more CS2 items (by market_hash_name) across marketplaces. ' +
                'Tries the Pricempire v4 API first (paid tier, richer per-source pricing); if that endpoint is ' +
                'unavailable (e.g. plan restriction) it falls back to the free v3 getAllItems endpoint. The ' +
                'response indicates which API tier was used, or reports the failure clearly.',
            inputSchema: {
                market_hash_names: z
                    .array(z.string())
                    .min(1)
                    .describe('One or more exact item market_hash_name values to look up, e.g. "AK-47 | Redline (Field-Tested)".'),
                sources: sourcesSchema,
                currency: currencySchema,
            },
        },
        async ({ market_hash_names, sources, currency }) => {
            const wanted = new Set(market_hash_names.map((n) => n.toLowerCase()));
            const usedSources = withDefaultSources(sources);
            const usedCurrency = currency ?? defaultCurrency;

            try {
                const all: ItemPriceResponse[] = await pricempireClient.v4.getPrices({
                    currency: usedCurrency,
                    sources: usedSources,
                });
                const matches = all.filter((i) => wanted.has(i.market_hash_name.toLowerCase()));
                const foundNames = new Set(matches.map((m) => m.market_hash_name.toLowerCase()));
                const notFound = market_hash_names.filter((n) => !foundNames.has(n.toLowerCase()));

                return json({
                    apiTier: 'v4',
                    currency: usedCurrency,
                    sources: usedSources,
                    items: matches,
                    notFound,
                });
            } catch (v4Err) {
                const v4Error = toToolError(v4Err);
                try {
                    const all = await pricempireClient.v3.getAllItems({
                        currency: usedCurrency,
                        sources: usedSources,
                    });
                    const list: Array<{ market_hash_name: string; prices: unknown[]; marketcap?: number }> = Array.isArray(all)
                        ? all
                        : Object.values(all ?? {});
                    const matches = list.filter((i) => wanted.has((i.market_hash_name ?? '').toLowerCase()));
                    const foundNames = new Set(matches.map((m) => m.market_hash_name.toLowerCase()));
                    const notFound = market_hash_names.filter((n) => !foundNames.has(n.toLowerCase()));

                    return json({
                        apiTier: 'v3',
                        currency: usedCurrency,
                        sources: usedSources,
                        items: matches,
                        notFound,
                        note: 'v4 (paid tier) request failed, fell back to v3 getAllItems.',
                        v4Error,
                    });
                } catch (v3Err) {
                    return errorResult(v3Err);
                }
            }
        },
    );

    server.registerTool(
        'get_price_history',
        {
            title: 'Get item price history',
            description:
                'Get historical price data for a given marketplace source over a number of days (Pricempire v3 ' +
                'getPriceHistories). Useful for "show me price history for X" style questions about market trends.',
            inputSchema: {
                source: z
                    .string()
                    .optional()
                    .describe('Marketplace source key, e.g. "buff163", "steam", "csfloat". Defaults to "buff163".'),
                days: z.number().int().positive().optional().describe('Number of days of history to return. Defaults to 30.'),
                currency: currencySchema,
                appId: z.number().int().positive().optional().describe('Steam app ID. Defaults to 730 (CS2).'),
            },
        },
        async ({ source, days, currency, appId }) => {
            try {
                const history = await pricempireClient.v3.getPriceHistories({
                    source: source ?? 'buff163',
                    days: days ?? 30,
                    currency: currency ?? defaultCurrency,
                    appId: appId ?? 730,
                });
                return json({
                    source: source ?? 'buff163',
                    days: days ?? 30,
                    currency: currency ?? defaultCurrency,
                    history,
                });
            } catch (err) {
                return errorResult(err);
            }
        },
    );

    server.registerTool(
        'analyze_portfolio',
        {
            title: 'Analyze portfolio',
            description:
                'Fetch your Pricempire trader portfolio(s) once and return a structured analysis: total value, ' +
                'invested amount, profit/loss and ROI, a breakdown by item category (skin/container/glove/agent/' +
                'charm/sticker) with subtotals and percentages, the top N most valuable holdings, and how many ' +
                'items had no current price match. Output is structured JSON, not prose, so the calling agent can ' +
                'turn it into a narrative for the user.',
            inputSchema: {
                portfolio: portfolioSchema,
                topN: z.number().int().positive().optional().describe('Number of top items to include. Defaults to 10.'),
            },
        },
        async ({ portfolio, topN }) => {
            try {
                const { selected, items } = await fetchSelectedPortfolioItems(portfolio);

                type Bucket = { count: number; value: number };
                const byCategory = new Map<string, Bucket>();
                let unpricedCount = 0;

                for (const item of items) {
                    if (item.currentValue === null) unpricedCount += 1;
                    const bucket = byCategory.get(item.category) ?? { count: 0, value: 0 };
                    bucket.count += 1;
                    bucket.value += item.currentValue ?? 0;
                    byCategory.set(item.category, bucket);
                }

                const totalValue = selected.reduce((sum, p) => sum + (cents(p.value) ?? 0), 0);
                const totalInvested = selected.reduce((sum, p) => sum + (cents(p.total_invested) ?? 0), 0);
                const totalProfitLoss = selected.reduce((sum, p) => sum + (cents(p.profit_loss) ?? 0), 0);

                const breakdownByCategory = Array.from(byCategory.entries())
                    .map(([key, b]) => ({
                        key,
                        count: b.count,
                        value: b.value,
                        percentOfTotal: totalValue > 0 ? Number(((b.value / totalValue) * 100).toFixed(2)) : null,
                    }))
                    .sort((a, b) => b.value - a.value);

                const topItems = [...items]
                    .sort((a, b) => (b.currentValue ?? -Infinity) - (a.currentValue ?? -Infinity))
                    .slice(0, topN ?? 10);

                return json({
                    portfolios: selected.map((p) => ({ name: p.name, slug: p.slug, currency: p.currency })),
                    totalValue,
                    totalInvested,
                    totalProfitLoss,
                    roi: totalInvested > 0 ? Number(((totalProfitLoss / totalInvested) * 100).toFixed(2)) : null,
                    itemCount: items.length,
                    unpricedItemCount: unpricedCount,
                    breakdownByCategory,
                    topItems,
                });
            } catch (err) {
                return errorResult(err);
            }
        },
    );
}
