import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { extname, join, normalize, resolve } from 'node:path';

export interface CdpDragOptions {
  steps?: number;
  stepDelayMs?: number;
  holdBeforeMoveMs?: number;
  holdBeforeReleaseMs?: number;
  onAfterStart?: () => Promise<void> | void;
  onBeforeRelease?: () => Promise<void> | void;
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json',
};

function findChromeBinary(): string {
  const candidates = [
    process.env['CHROME_PATH'],
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter((p): p is string => Boolean(p));

  for (const path of candidates) {
    if (existsSync(path)) return path;
  }
  throw new Error(`Could not find Chrome/Chromium binary. Set CHROME_PATH. Checked: ${candidates.join(', ')}`);
}

export async function startStaticServer(rootDir: string): Promise<{ url: string; close: () => Promise<void> }> {
  const absRoot = resolve(rootDir);
  if (!existsSync(join(absRoot, 'index.html'))) {
    throw new Error(`Build output not found at ${absRoot}/index.html. Run "npm run build" before "npm run test:e2e".`);
  }

  const server: Server = createServer((req, res) => {
    const rawUrl = (req.url ?? '/').split('?')[0];
    const cleanPath = normalize(rawUrl).replace(/^(\.\.(\/|\\|$))+/, '');
    let filePath = join(absRoot, cleanPath === '/' ? 'index.html' : cleanPath);

    if (!existsSync(filePath) || statSync(filePath).isDirectory()) {
      filePath = join(absRoot, 'index.html');
    }

    try {
      const data = readFileSync(filePath);
      const mime = MIME_TYPES[extname(filePath).toLowerCase()] ?? 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'no-store' });
      res.end(data);
    } catch {
      res.writeHead(404);
      res.end('Not found');
    }
  });

  await new Promise<void>(resolveReady => server.listen(0, '127.0.0.1', resolveReady));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to resolve static server port');
  }

  return {
    url: `http://127.0.0.1:${address.port}/`,
    close: () =>
      new Promise<void>((resolveClose, rejectClose) =>
        server.close(err => (err ? rejectClose(err) : resolveClose())),
      ),
  };
}

export class CdpBrowser {
  private readonly chrome: ChildProcess;
  private readonly ws: WebSocket;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (value: Record<string, unknown>) => void; reject: (err: Error) => void }
  >();
  private readonly eventListeners = new Map<string, Set<(params: Record<string, unknown>) => void>>();

  private constructor(chrome: ChildProcess, ws: WebSocket) {
    this.chrome = chrome;
    this.ws = ws;

    ws.addEventListener('message', event => {
      const msg = JSON.parse(String(event.data)) as {
        id?: number;
        result?: Record<string, unknown>;
        error?: { message?: string };
        method?: string;
        params?: Record<string, unknown>;
      };

      if (typeof msg.id === 'number') {
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          if (msg.error) {
            entry.reject(new Error(msg.error.message ?? 'CDP error'));
          } else {
            entry.resolve(msg.result ?? {});
          }
        }
      } else if (msg.method) {
        const listeners = this.eventListeners.get(msg.method);
        if (listeners) {
          for (const listener of listeners) {
            listener(msg.params ?? {});
          }
        }
      }
    });
  }

  static async launch(): Promise<CdpBrowser> {
    const chromePath = findChromeBinary();
    const chrome = spawn(
      chromePath,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--remote-debugging-port=0',
        '--window-size=1280,860',
        '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding',
        '--disable-backgrounding-occluded-windows',
        'about:blank',
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );

    const wsBrowserUrl = await new Promise<string>((resolveUrl, rejectUrl) => {
      let stderr = '';
      const timer = setTimeout(() => {
        chrome.kill('SIGKILL');
        rejectUrl(new Error(`Timed out waiting for Chrome DevTools URL. Stderr:\n${stderr}`));
      }, 15000);

      chrome.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
        const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (match) {
          clearTimeout(timer);
          resolveUrl(match[1]);
        }
      });

      chrome.once('exit', code => {
        clearTimeout(timer);
        rejectUrl(new Error(`Chrome exited prematurely with code ${code}. Stderr:\n${stderr}`));
      });
    });

    const parsed = new URL(wsBrowserUrl);
    const listRes = await fetch(`http://${parsed.host}/json/list`);
    const targets = (await listRes.json()) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
    const pageTarget = targets.find(t => t.type === 'page' && t.webSocketDebuggerUrl);
    if (!pageTarget?.webSocketDebuggerUrl) {
      chrome.kill('SIGKILL');
      throw new Error('Could not find Chrome page target for CDP');
    }

    const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise<void>((resolveOpen, rejectOpen) => {
      ws.addEventListener('open', () => resolveOpen(), { once: true });
      ws.addEventListener('error', () => rejectOpen(new Error('CDP WebSocket failed to connect')), { once: true });
    });

    const browser = new CdpBrowser(chrome, ws);
    await browser.send('Page.enable');
    await browser.send('Runtime.enable');
    await browser.send('DOM.enable');
    await browser.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
    });
    return browser;
  }

  async send(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((resolveCmd, rejectCmd) => {
      this.pending.set(id, { resolve: resolveCmd, reject: rejectCmd });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  on(method: string, handler: (params: Record<string, unknown>) => void): () => void {
    let set = this.eventListeners.get(method);
    if (!set) {
      set = new Set();
      this.eventListeners.set(method, set);
    }
    set.add(handler);
    return () => set.delete(handler);
  }

  async setViewport(width: number, height: number, mobile = false): Promise<void> {
    await this.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile,
    });
  }

  async goto(url: string): Promise<void> {
    const loadPromise = new Promise<void>(resolveLoad => {
      const off = this.on('Page.loadEventFired', () => {
        off();
        resolveLoad();
      });
    });
    await this.send('Page.navigate', { url });
    await loadPromise;
  }

  async evaluate<T>(expression: string): Promise<T> {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    const details = result['exceptionDetails'] as
      | { text?: string; exception?: { description?: string } }
      | undefined;
    if (details) {
      throw new Error(details.exception?.description ?? details.text ?? 'Runtime.evaluate exception');
    }
    const remote = result['result'] as { value?: T } | undefined;
    return remote?.value as T;
  }

  async waitFor(predicateExpr: string, timeoutMs = 10000, pollMs = 40): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const ok = await this.evaluate<boolean>(`Boolean(${predicateExpr})`);
      if (ok) return;
      await this.sleep(pollMs);
    }
    throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${predicateExpr}`);
  }

  async sleep(ms: number): Promise<void> {
    await new Promise(r => setTimeout(r, ms));
  }

  async click(x: number, y: number): Promise<void> {
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 });
    await this.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x,
      y,
      button: 'left',
      buttons: 1,
      clickCount: 1,
    });
    await this.sleep(25);
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x,
      y,
      button: 'left',
      buttons: 0,
      clickCount: 1,
    });
  }

  async drag(fromX: number, fromY: number, toX: number, toY: number, options: CdpDragOptions = {}): Promise<void> {
    const steps = options.steps ?? 16;
    const stepDelayMs = options.stepDelayMs ?? 16;
    const holdBeforeMoveMs = options.holdBeforeMoveMs ?? 20;
    const holdBeforeReleaseMs = options.holdBeforeReleaseMs ?? 40;

    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: fromX,
      y: fromY,
      button: 'none',
      buttons: 0,
    });
    await this.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: fromX,
      y: fromY,
      button: 'left',
      buttons: 1,
      clickCount: 1,
    });
    await this.sleep(holdBeforeMoveMs);

    // Trigger initial movement past CDK drag threshold
    const startDx = toX >= fromX ? Math.min(12, toX - fromX) : Math.max(-12, toX - fromX);
    const startDy = toY >= fromY ? Math.min(12, toY - fromY) : Math.max(-12, toY - fromY);
    const firstX = fromX + (startDx === 0 && startDy === 0 ? 8 : startDx);
    const firstY = fromY + startDy;
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: firstX,
      y: firstY,
      button: 'left',
      buttons: 1,
    });
    await this.sleep(32);

    if (options.onAfterStart) {
      await options.onAfterStart();
    }

    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const x = firstX + (toX - firstX) * t;
      const y = firstY + (toY - firstY) * t;
      await this.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x,
        y,
        button: 'left',
        buttons: 1,
      });
      await this.sleep(stepDelayMs);
    }

    if (holdBeforeReleaseMs > 0) {
      await this.sleep(holdBeforeReleaseMs);
    }

    if (options.onBeforeRelease) {
      await options.onBeforeRelease();
    }

    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: toX,
      y: toY,
      button: 'left',
      buttons: 0,
      clickCount: 1,
    });
  }

  async close(): Promise<void> {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
    if (!this.chrome.killed) {
      this.chrome.kill('SIGTERM');
      await new Promise<void>(resolveExit => {
        const force = setTimeout(() => {
          this.chrome.kill('SIGKILL');
          resolveExit();
        }, 2000);
        this.chrome.once('exit', () => {
          clearTimeout(force);
          resolveExit();
        });
      });
    }
  }
}
