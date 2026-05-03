/**
 * obscura-mcp — MCP server powered by Obscura + Playwright
 *
 * Architecture:
 *   Obscura (CDP server, Rust) ←── Playwright-core (CDP client) ←── MCP tools
 *
 * Obscura advantages used:
 *   - 30 MB memory vs 200+ MB Chrome
 *   - 85 ms page load vs ~500 ms
 *   - Built-in stealth / anti-fingerprinting
 *   - Parallel scraping with concurrency control
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { chromium } from 'playwright-core';
import { spawn } from 'child_process';
import { existsSync } from 'fs';

// ─── Config ──────────────────────────────────────────────────────────────────

const CONFIG = {
  obscuraPath:    process.env.OBSCURA_PATH    || './obscura',
  obscuraPort:    parseInt(process.env.OBSCURA_PORT || '19222'),
  stealth:        process.env.OBSCURA_STEALTH !== 'false',   // default on
  connectTimeout: parseInt(process.env.CONNECT_TIMEOUT || '10000'),
  navTimeout:     parseInt(process.env.NAV_TIMEOUT     || '30000'),
  // If OBSCURA_EXTERNAL=true, don't manage the Obscura process (already running)
  externalServer: process.env.OBSCURA_EXTERNAL === 'true',
};

// ─── Browser Manager ─────────────────────────────────────────────────────────

class ObscuraBrowserManager {
  constructor() {
    this._proc    = null;
    this.browser  = null;
    this.context  = null;
    this.page     = null;
    this._ready   = false;
  }

  get cdpEndpoint() {
    return `ws://127.0.0.1:${CONFIG.obscuraPort}`;
  }

  /** Start the Obscura process (unless using external server) */
  async _startObscura() {
    if (CONFIG.externalServer) {
      console.error('[obscura-mcp] Using external Obscura server at', this.cdpEndpoint);
      return;
    }
    if (!existsSync(CONFIG.obscuraPath)) {
      throw new Error(`Obscura binary not found at: ${CONFIG.obscuraPath}\n` +
        `Set OBSCURA_PATH env var or place binary at ./obscura`);
    }

    const args = ['serve', '--port', String(CONFIG.obscuraPort)];
    if (CONFIG.stealth) args.push('--stealth');

    console.error(`[obscura-mcp] Starting: ${CONFIG.obscuraPath} ${args.join(' ')}`);
    this._proc = spawn(CONFIG.obscuraPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });

    await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('Obscura did not start within 5 s')),
        5000
      );
      const onData = (chunk) => {
        const s = chunk.toString();
        console.error('[obscura]', s.trim());
        // Obscura prints something like "Listening on ws://..." when ready
        if (s.includes('Listening') || s.includes('ready') || s.includes('9222')) {
          clearTimeout(timer);
          resolve();
        }
      };
      this._proc.stdout.on('data', onData);
      this._proc.stderr.on('data', onData);
      this._proc.on('error', (e) => { clearTimeout(timer); reject(e); });
      this._proc.on('exit',  (code) => {
        if (code !== 0) { clearTimeout(timer); reject(new Error(`Obscura exited with code ${code}`)); }
      });
    });
  }

  /** Connect Playwright to the running Obscura CDP server */
  async init() {
    if (this._ready) return;
    await this._startObscura();

    console.error('[obscura-mcp] Connecting Playwright to', this.cdpEndpoint);
    this.browser = await chromium.connectOverCDP({
      endpointURL: this.cdpEndpoint,
      timeout: CONFIG.connectTimeout,
    });
    this.context = await this.browser.newContext();
    this.page    = await this.context.newPage();
    this.page.setDefaultTimeout(CONFIG.navTimeout);
    this._ready = true;
    console.error('[obscura-mcp] Ready ✅');
  }

  async ensureReady() {
    if (!this._ready) await this.init();
  }

  async close() {
    if (this.browser)  await this.browser.close().catch(() => {});
    if (this._proc)    this._proc.kill();
    this._ready = false;
  }
}

const bm = new ObscuraBrowserManager();

// ─── Tool Handlers ───────────────────────────────────────────────────────────

const TOOLS = [
  {
    name: 'browser_navigate',
    description: 'Navigate to a URL. Powered by Obscura — typically < 90 ms page load.',
    inputSchema: {
      type: 'object',
      properties: {
        url:       { type: 'string', description: 'Full URL including scheme' },
        waitUntil: {
          type: 'string',
          enum: ['load', 'domcontentloaded', 'networkidle'],
          description: 'Navigation completion condition (default: domcontentloaded)'
        },
      },
      required: ['url'],
    },
  },
  {
    name: 'browser_screenshot',
    description: 'Capture a screenshot of the current page.',
    inputSchema: {
      type: 'object',
      properties: {
        fullPage: { type: 'boolean', description: 'Capture full scrollable page (default: false)' },
      },
    },
  },
  {
    name: 'browser_get_content',
    description: 'Get the current page content as HTML, plain text, or markdown.',
    inputSchema: {
      type: 'object',
      properties: {
        format: {
          type: 'string',
          enum: ['html', 'text', 'markdown'],
          description: 'Output format (default: text)'
        },
      },
    },
  },
  {
    name: 'browser_evaluate',
    description: 'Execute a JavaScript expression in the page context and return the result.',
    inputSchema: {
      type: 'object',
      properties: {
        expression: { type: 'string', description: 'JS expression to evaluate' },
      },
      required: ['expression'],
    },
  },
  {
    name: 'browser_click',
    description: 'Click an element matched by a CSS selector.',
    inputSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'CSS selector for the element to click' },
      },
      required: ['selector'],
    },
  },
  {
    name: 'browser_fill',
    description: 'Type text into an input field.',
    inputSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'CSS selector for the input' },
        value:    { type: 'string', description: 'Text to type' },
      },
      required: ['selector', 'value'],
    },
  },
  {
    name: 'browser_scrape_parallel',
    description:
      'Scrape multiple URLs in parallel — Obscura handles concurrency at the browser level, ' +
      'giving much better throughput than headless Chrome.',
    inputSchema: {
      type: 'object',
      properties: {
        urls: {
          type: 'array',
          items: { type: 'string' },
          description: 'List of URLs to scrape',
        },
        expression: {
          type: 'string',
          description: 'JS expression evaluated on each page (return value is collected)',
        },
        concurrency: {
          type: 'number',
          description: 'Max simultaneous pages (default: 10)',
        },
        waitUntil: {
          type: 'string',
          enum: ['load', 'domcontentloaded', 'networkidle'],
        },
      },
      required: ['urls', 'expression'],
    },
  },
  {
    name: 'browser_get_cookies',
    description: 'Return all cookies for the current page.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'browser_set_cookies',
    description: 'Inject cookies into the browser context.',
    inputSchema: {
      type: 'object',
      properties: {
        cookies: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              name:   { type: 'string' },
              value:  { type: 'string' },
              domain: { type: 'string' },
              path:   { type: 'string' },
            },
            required: ['name', 'value', 'domain'],
          },
        },
      },
      required: ['cookies'],
    },
  },
  {
    name: 'browser_close',
    description: 'Close the browser and stop the Obscura server.',
    inputSchema: { type: 'object', properties: {} },
  },
];

// ─── Handler implementations ──────────────────────────────────────────────────

async function handleTool(name, args) {
  await bm.ensureReady();
  const { page, context } = bm;

  switch (name) {

    case 'browser_navigate': {
      const start = Date.now();
      await page.goto(args.url, {
        waitUntil: args.waitUntil || 'domcontentloaded',
        timeout: CONFIG.navTimeout,
      });
      const ms = Date.now() - start;
      return text(`Navigated to ${args.url} in ${ms} ms`);
    }

    case 'browser_screenshot': {
      const buf = await page.screenshot({ fullPage: args.fullPage ?? false });
      return {
        content: [{
          type: 'image',
          data: buf.toString('base64'),
          mimeType: 'image/png',
        }],
      };
    }

    case 'browser_get_content': {
      const fmt = args.format || 'text';
      let content;
      if (fmt === 'html') {
        content = await page.content();
      } else if (fmt === 'markdown') {
        // Obscura exposes LP.getMarkdown via CDP — access through evaluate
        content = await page.evaluate(() => {
          // Simplified DOM-to-markdown fallback (Obscura would handle this natively)
          const walk = (el, depth = 0) => {
            if (!el) return '';
            const tag = el.tagName?.toLowerCase();
            if (['script', 'style', 'noscript'].includes(tag)) return '';
            if (tag === 'a')  return `[${el.textContent}](${el.href})`;
            if (tag === 'img') return `![${el.alt}](${el.src})`;
            if (/^h[1-6]$/.test(tag)) return `${'#'.repeat(+tag[1])} ${el.textContent}\n`;
            if (tag === 'p')  return `${el.textContent}\n\n`;
            if (tag === 'li') return `- ${el.textContent}\n`;
            return Array.from(el.childNodes).map(n =>
              n.nodeType === 3 ? n.textContent : walk(n, depth + 1)
            ).join('');
          };
          return walk(document.body);
        });
      } else {
        content = await page.evaluate(() => document.body?.innerText || '');
      }
      return text(content);
    }

    case 'browser_evaluate': {
      const result = await page.evaluate(args.expression);
      return text(JSON.stringify(result, null, 2));
    }

    case 'browser_click': {
      await page.click(args.selector);
      return text(`Clicked: ${args.selector}`);
    }

    case 'browser_fill': {
      await page.fill(args.selector, args.value);
      return text(`Filled "${args.selector}" with "${args.value}"`);
    }

    case 'browser_scrape_parallel': {
      const { urls, expression, concurrency = 10, waitUntil = 'domcontentloaded' } = args;
      const results = [];
      const start = Date.now();

      // Process in chunks
      for (let i = 0; i < urls.length; i += concurrency) {
        const chunk = urls.slice(i, i + concurrency);
        const chunkResults = await Promise.all(
          chunk.map(async (url) => {
            const p = await context.newPage();
            try {
              await p.goto(url, { waitUntil, timeout: CONFIG.navTimeout });
              const value = await p.evaluate(expression);
              return { url, value, success: true };
            } catch (err) {
              return { url, error: err.message, success: false };
            } finally {
              await p.close().catch(() => {});
            }
          })
        );
        results.push(...chunkResults);
      }

      const ms = Date.now() - start;
      const ok = results.filter(r => r.success).length;
      return text(
        `Scraped ${urls.length} URLs in ${ms} ms (${ok} success, ${urls.length - ok} failed)\n\n` +
        JSON.stringify(results, null, 2)
      );
    }

    case 'browser_get_cookies': {
      const cookies = await context.cookies();
      return text(JSON.stringify(cookies, null, 2));
    }

    case 'browser_set_cookies': {
      await context.addCookies(args.cookies);
      return text(`Set ${args.cookies.length} cookie(s)`);
    }

    case 'browser_close': {
      await bm.close();
      return text('Browser and Obscura server closed');
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

function text(s) {
  return { content: [{ type: 'text', text: String(s) }] };
}

// ─── MCP Server wiring ────────────────────────────────────────────────────────

const server = new Server(
  { name: 'obscura-browser', version: '0.1.0' },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args } = req.params;
  try {
    return await handleTool(name, args || {});
  } catch (err) {
    return {
      content: [{ type: 'text', text: `Error: ${err.message}` }],
      isError: true,
    };
  }
});

// Graceful shutdown
process.on('SIGINT',  () => bm.close().finally(() => process.exit(0)));
process.on('SIGTERM', () => bm.close().finally(() => process.exit(0)));

// Start
const transport = new StdioServerTransport();
await server.connect(transport);
console.error('[obscura-mcp] MCP server listening on stdio');
