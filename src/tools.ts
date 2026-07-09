import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { pricempireClient, defaultCurrency, defaultSources } from './client.js';
import { toToolError } from './errors.js';
import type { ItemPriceResponse, TraderPortfolioSummary, TraderPortfolioItem } from '@pricempire/api';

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

const currencySchema = z
    .string()
    .optional()
    .describe('Currency code (e.g. "USD", "EUR"). Defaults to the server-configured DEFAULT_CURRENCY.');
const sourcesSchema = z
    .array(z.string())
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
            const usedSources = sources && sources.length > 0 ? sources : defaultSources;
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
