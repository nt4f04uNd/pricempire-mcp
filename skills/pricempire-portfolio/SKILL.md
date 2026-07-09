# Pricempire Portfolio Skill

Use this skill when the user asks about their CS2 (Counter-Strike 2) skin **trader portfolio**
on Pricempire — e.g. "analyze my CS2 portfolio", "what are my most valuable items", "how's my
portfolio doing", "show me price history for X".

This skill assumes the **pricempire-mcp** MCP server is connected and its tools
(`get_portfolio_value`, `list_portfolio_items`, `get_item_prices`, `get_price_history`,
`analyze_portfolio`) are available.

## General approach

- Don't ask the user for their API key or a Steam ID — the server is pre-configured via
  environment variables and reads whichever portfolio(s) belong to the account tied to the API
  key.
- Accounts can have **multiple named portfolios** (e.g. "Main portfolio", "Secondary portfolio").
  By default, tools combine all portfolios. Only pass the optional `portfolio` argument (name or
  slug) if the user names a specific one (e.g. "how much is my 'Secondary portfolio' portfolio
  worth?").
- Prefer `analyze_portfolio` for broad questions — it does one portfolio fetch and returns
  everything needed (totals, invested/P&L/ROI, category breakdown, top items) in one structured
  call, which is cheaper than chaining multiple tools.
- All tools return structured JSON, including errors (`{ error: true, kind, message, ... }`).
  Never surface raw error objects to the user — translate `kind` into plain language (e.g.
  `auth` → "your Pricempire API key looks invalid or missing, or this feature needs Trader-tier
  access", `forbidden` → "that needs a higher Pricempire plan", `rate_limit` → "Pricempire is
  rate-limiting requests, try again shortly").
- Turn the structured JSON into a concise, readable summary for the user (numbers, short
  bullet/table breakdowns) rather than dumping raw JSON, unless they ask for raw data.

## Common requests → tool mapping

**"Analyze my CS2 portfolio" / "How's my portfolio doing?"**
Call `analyze_portfolio` (optionally with `topN`). Summarize: total value, total invested,
profit/loss and ROI, category breakdown with percentages, and top holdings. Mention
`unpricedItemCount` if non-zero.

**"What's my portfolio worth?" / "Total portfolio value"**
Call `get_portfolio_value` for a quick answer (per-portfolio and combined value, 24h change,
invested amount, P&L, ROI). Use `analyze_portfolio` instead if the user also wants a category
breakdown or top items.

**"What are my most valuable items?" / "Show me my top N skins"**
Call `list_portfolio_items` with `limit` set to N (or reuse `analyze_portfolio`'s `topItems` if
you already called it). Present as a short ranked list with name, current value, category,
float/paint seed/stickers where relevant, and unrealized P&L.

**"How much have I invested?" / "What's my ROI?" / "Am I up or down?"**
Use `get_portfolio_value` or `analyze_portfolio` — both include `totalInvested`,
`totalProfitLoss`/`profitLoss`, and `roi` per portfolio and combined.

**"What are current prices for <item name>?" / "Compare prices for X across markets"**
Call `get_item_prices` with `market_hash_names` set to the exact item name(s) the user gave (ask
for the exact market_hash_name only if genuinely ambiguous, e.g. wear/StatTrak variant unclear).
Note which API tier (`apiTier`: `v4` or `v3`) was used. If it errors out entirely, tell the user
this needs separate market-data API access beyond the Trader tier used for portfolio tools.

**"Show me price history for X" / "Has this item been trending up/down?"**
Call `get_price_history` with the relevant `source` (marketplace, e.g. "buff163", "steam") and
`days`. Summarize the trend direction and notable swings rather than listing every data point.

**Filtering by value ("only show items worth more than $50")**
Use `list_portfolio_items` with `min_value` set accordingly.

**Working with a specific portfolio ("what's in my 'Secondary portfolio' portfolio?")**
Pass `portfolio` (name or slug, case-insensitive substring match on name) to any of
`get_portfolio_value`, `list_portfolio_items`, or `analyze_portfolio`.

## Things to avoid

- Don't invent per-item prices when `currentValue`/`currentPrice` is `null` for an item — say
  pricing wasn't available for that item instead of guessing.
- Don't call multiple tools that each re-fetch the whole portfolio when `analyze_portfolio` or a
  single `list_portfolio_items` call already has what's needed.
- Don't treat this skill as covering alerting, scheduled monitoring, or trading automation — the
  server is on-demand/read-only only.
