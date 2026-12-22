import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import { CdpBrowser, startStaticServer } from './cdp_client';

interface RectBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
  cx: number;
  cy: number;
}

interface PedalSnapshot {
  index: number;
  title: string;
  tag: string;
  ariaLabel: string;
  isWide: boolean;
  isRack: boolean;
  rect: RectBox;
}

interface ChainSnapshot {
  chainScale: number;
  pre: PedalSnapshot[];
  post: PedalSnapshot[];
  preEmpty: Array<{ label: string; rect: RectBox }>;
  postEmpty: Array<{ label: string; rect: RectBox }>;
  preListRect: RectBox | null;
  postListRect: RectBox | null;
  ampRect: RectBox | null;
  trackRect: RectBox | null;
}

interface MobileChainSnapshot {
  pre: Array<{ title: string; subtitle: string; rowRect: RectBox; handleRect: RectBox }>;
  post: Array<{ title: string; subtitle: string; rowRect: RectBox; handleRect: RectBox }>;
  preListRect: RectBox | null;
  postListRect: RectBox | null;
  ampRect: RectBox | null;
}

const DIST_DIR = resolve(process.cwd(), 'dist/refuse');

describe('Signal Chain Drag & Drop (Real Chrome CDP)', () => {
  let server: { url: string; close: () => Promise<void> } | null = null;
  let browser: CdpBrowser;
  let baseUrl: string;

  beforeAll(async () => {
    if (process.env['E2E_URL']) {
      baseUrl = process.env['E2E_URL'];
    } else {
      server = await startStaticServer(DIST_DIR);
      baseUrl = server.url;
    }
    browser = await CdpBrowser.launch();
  });

  afterAll(async () => {
    await browser?.close();
    await server?.close();
  });

  async function openDemoDesktop(): Promise<void> {
    await browser.setViewport(1280, 860, false);
    await browser.goto(baseUrl);
    await browser.waitFor(`document.querySelector('fuse-signal-chain')`);

    // Dismiss Welcome dialog if present
    const hasDialog = await browser.evaluate<boolean>(`Boolean(document.querySelector('fuse-welcome-dialog'))`);
    if (hasDialog) {
      await browser.evaluate(`
        (() => {
          const btn = document.querySelector('fuse-welcome-dialog mat-dialog-actions button:first-child');
          if (btn) btn.click();
        })()
      `);
      await browser.waitFor(`!document.querySelector('fuse-welcome-dialog')`);
      await browser.waitFor(`!document.querySelector('.cdk-overlay-backdrop')`);
    }

    await browser.waitFor(`document.querySelectorAll('#pre-drop-list .pedal-node, #post-drop-list .pedal-node').length > 0`);
    await browser.sleep(120);
  }

  async function getDesktopSnapshot(): Promise<ChainSnapshot> {
    return browser.evaluate<ChainSnapshot>(`
      (() => {
        const toRect = el => {
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return {
            left: r.left,
            top: r.top,
            right: r.right,
            bottom: r.bottom,
            width: r.width,
            height: r.height,
            cx: r.left + r.width / 2,
            cy: r.top + r.height / 2,
          };
        };
        const readPedals = selector =>
          Array.from(document.querySelectorAll(selector)).map((el, index) => ({
            index,
            title: el.querySelector('.pedal-title')?.textContent?.trim() ?? '',
            tag: el.querySelector('.pedal-tag')?.textContent?.trim() ?? '',
            ariaLabel: el.getAttribute('aria-label') ?? '',
            isWide: el.classList.contains('wide-device'),
            isRack: el.classList.contains('rack-device'),
            rect: toRect(el),
          }));
        const readEmpty = selector =>
          Array.from(document.querySelectorAll(selector)).map(el => ({
            label: el.querySelector('.empty-label')?.textContent?.trim() ?? '',
            rect: toRect(el),
          }));
        const canvas = document.querySelector('.tone-canvas');
        const chainScale = canvas ? parseFloat(getComputedStyle(canvas).getPropertyValue('--chain-scale')) || 1 : 1;
        return {
          chainScale,
          pre: readPedals('#pre-drop-list .pedal-node'),
          post: readPedals('#post-drop-list .pedal-node'),
          preEmpty: readEmpty('#pre-drop-list .wire-empty-node'),
          postEmpty: readEmpty('#post-drop-list .wire-empty-node'),
          preListRect: toRect(document.querySelector('#pre-drop-list')),
          postListRect: toRect(document.querySelector('#post-drop-list')),
          ampRect: toRect(document.querySelector('.amp-node')),
          trackRect: toRect(document.querySelector('.chain-track')),
        };
      })()
    `);
  }

  async function getMobileSnapshot(): Promise<MobileChainSnapshot> {
    return browser.evaluate<MobileChainSnapshot>(`
      (() => {
        const toRect = el => {
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return {
            left: r.left,
            top: r.top,
            right: r.right,
            bottom: r.bottom,
            width: r.width,
            height: r.height,
            cx: r.left + r.width / 2,
            cy: r.top + r.height / 2,
          };
        };
        const readRows = selector =>
          Array.from(document.querySelectorAll(selector)).map(el => ({
            title: el.querySelector('.mobile-row-title')?.textContent?.trim() ?? '',
            subtitle: el.querySelector('.mobile-row-subtitle')?.textContent?.trim() ?? '',
            rowRect: toRect(el),
            handleRect: toRect(el.querySelector('.mobile-drag-handle')),
          }));
        return {
          pre: readRows('#mobile-pre-drop-list .mobile-chain-row'),
          post: readRows('#mobile-post-drop-list .mobile-chain-row'),
          preListRect: toRect(document.querySelector('#mobile-pre-drop-list')),
          postListRect: toRect(document.querySelector('#mobile-post-drop-list')),
          ampRect: toRect(document.querySelector('.mobile-amp-row')),
        };
      })()
    `);
  }

  /** Ensure all 4 DSP categories (STOMP, MOD, DELAY, REVERB) exist on the board via real UI clicks. */
  async function ensureAllFourEffectsPresent(): Promise<void> {
    for (let attempt = 0; attempt < 4; attempt++) {
      const hasEmpty = await browser.evaluate<boolean>(
        `document.querySelectorAll('#pre-drop-list .wire-empty-node').length > 0`,
      );
      if (!hasEmpty) return;

      await browser.evaluate(`document.querySelector('#pre-drop-list .wire-empty-node')?.click()`);
      await browser.waitFor(`document.querySelector('fuse-effect-editor .model-select-btn')`);
      await browser.evaluate(`document.querySelector('fuse-effect-editor .model-select-btn')?.click()`);
      await browser.waitFor(`document.querySelectorAll('.mat-mdc-menu-panel button.mat-mdc-menu-item').length > 0`);
      await browser.evaluate(`
        (() => {
          const items = Array.from(document.querySelectorAll('.mat-mdc-menu-panel button.mat-mdc-menu-item'));
          const pick = items.find(b => !b.classList.contains('remove-menu-item')) ?? items[0];
          pick?.click();
        })()
      `);
      await browser.waitFor(`!document.querySelector('.cdk-overlay-backdrop')`);
      await browser.sleep(80);
    }
  }

  /** Move every effect currently in a given zone to the other zone using the editor's Move button. */
  async function moveAllEffectsToPre(): Promise<void> {
    for (let guard = 0; guard < 5; guard++) {
      const count = await browser.evaluate<number>(`document.querySelectorAll('#post-drop-list .pedal-node').length`);
      if (count === 0) return;
      await browser.evaluate(`document.querySelector('#post-drop-list .pedal-node')?.click()`);
      await browser.waitFor(`document.querySelector('fuse-effect-editor .pos-switch-btn')`);
      await browser.evaluate(`document.querySelector('fuse-effect-editor .pos-switch-btn')?.click()`);
      await browser.sleep(100);
    }
  }

  /** Clear all effects in Pre-Amp so Pre-Amp has 0 active pedals while Post-Amp keeps at least one. */
  async function ensureEmptyPreWithPostEffect(): Promise<void> {
    await ensureAllFourEffectsPresent();
    // Move all non-stomp pedals from Pre to Post first
    for (let guard = 0; guard < 6; guard++) {
      const moved = await browser.evaluate<boolean>(`
        (() => {
          const pedals = Array.from(document.querySelectorAll('#pre-drop-list .pedal-node'));
          const nonStomp = pedals.find(el => !(el.getAttribute('aria-label') ?? '').startsWith('Stompbox:'));
          if (!nonStomp) return false;
          nonStomp.click();
          return true;
        })()
      `);
      if (!moved) break;
      await browser.waitFor(`document.querySelector('fuse-effect-editor .pos-switch-btn')`);
      await browser.evaluate(`document.querySelector('fuse-effect-editor .pos-switch-btn')?.click()`);
      await browser.sleep(100);
    }
    // Remove any Stompbox remaining in Pre-Amp so Pre-Amp has 0 active pedals
    for (let guard = 0; guard < 4; guard++) {
      const hasPre = await browser.evaluate<boolean>(
        `document.querySelectorAll('#pre-drop-list .pedal-node').length > 0`,
      );
      if (!hasPre) break;
      await browser.evaluate(`document.querySelector('#pre-drop-list .pedal-node')?.click()`);
      await browser.waitFor(`document.querySelector('fuse-effect-editor .clear-btn')`);
      await browser.evaluate(`document.querySelector('fuse-effect-editor .clear-btn')?.click()`);
      await browser.sleep(100);
    }
  }

  beforeEach(async () => {
    await openDemoDesktop();
  });

  it('keeps drag preview anchored to grab point and placeholder matched to pedal geometry (zero pickup jump)', async () => {
    await ensureAllFourEffectsPresent();
    const before = await getDesktopSnapshot();
    const target = before.pre[0];
    expect(target).toBeDefined();

    let pickupMetrics: {
      previewRect: RectBox | null;
      placeholderRect: RectBox | null;
      ampRectDuring: RectBox | null;
    } | null = null;

    const grabX = target.rect.cx;
    const grabY = target.rect.cy;
    const moveDx = 24;

    await browser.drag(grabX, grabY, grabX + moveDx, grabY, {
      steps: 4,
      stepDelayMs: 16,
      onBeforeRelease: async () => {
        pickupMetrics = await browser.evaluate(`
          (() => {
            const toRect = el => {
              if (!el) return null;
              const r = el.getBoundingClientRect();
              return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
            };
            return {
              previewRect: toRect(document.querySelector('.cdk-drag-preview')),
              placeholderRect: toRect(document.querySelector('.cdk-drag-placeholder')),
              ampRectDuring: toRect(document.querySelector('.amp-node')),
            };
          })()
        `);
      },
    });

    await browser.sleep(450);

    expect(pickupMetrics?.previewRect).not.toBeNull();
    expect(pickupMetrics?.placeholderRect).not.toBeNull();

    // Preview must stay anchored to the grab point (not snap top-left corner to cursor!)
    const expectedPreviewLeft = target.rect.left + moveDx;
    const expectedPreviewTop = target.rect.top;
    expect(Math.abs(pickupMetrics!.previewRect!.left - expectedPreviewLeft)).toBeLessThanOrEqual(8);
    expect(Math.abs(pickupMetrics!.previewRect!.top - expectedPreviewTop)).toBeLessThanOrEqual(8);

    // Placeholder must match dragged pedal width & vertical bounds so the chain does not jump on pickup
    expect(Math.abs(pickupMetrics!.placeholderRect!.width - target.rect.width)).toBeLessThanOrEqual(4);
    expect(Math.abs(pickupMetrics!.placeholderRect!.top - target.rect.top)).toBeLessThanOrEqual(4);
    expect(Math.abs(pickupMetrics!.ampRectDuring!.left - before.ampRect!.left)).toBeLessThanOrEqual(4);
  });

  it('animates drop smoothly with spring settle and zero post-drop backward fly-back glitch', async () => {
    await ensureAllFourEffectsPresent();
    await moveAllEffectsToPre();
    const before = await getDesktopSnapshot();
    expect(before.pre.length).toBeGreaterThanOrEqual(2);

    const first = before.pre[0];
    const second = before.pre[1];

    // Install a MutationObserver + rAF tracker in the browser before drag release
    await browser.evaluate(`
      window.__dndMetrics = {
        animatingTransitionDurationMs: 0,
        animatingTransitionTiming: '',
        siblingTransitionDurationMs: 0,
        previewSamples: [],
        postDropFrames: [],
        trackingPostDrop: false,
      };
    `);

    await browser.drag(first.rect.cx, first.rect.cy, second.rect.cx + 16, second.rect.cy - 40, {
      steps: 14,
      stepDelayMs: 18,
      holdBeforeReleaseMs: 60,
      onBeforeRelease: async () => {
        await browser.evaluate(`
          (() => {
            const parseMs = val => {
              if (!val) return 0;
              return val.endsWith('ms') ? parseFloat(val) : parseFloat(val) * 1000;
            };
            const sibling = document.querySelector('#pre-drop-list .pedal-node:not(.cdk-drag-placeholder)');
            if (sibling) {
              const cs = getComputedStyle(sibling);
              const props = cs.transitionProperty.split(',').map(s => s.trim());
              const durs = cs.transitionDuration.split(',').map(s => s.trim());
              const idx = props.findIndex(p => p === 'transform' || p === 'all');
              window.__dndMetrics.siblingTransitionDurationMs = idx >= 0 ? parseMs(durs[idx]) : 0;
            }

            // Watch for .cdk-drag-animating on the preview element as soon as mouseup occurs
            const preview = document.querySelector('.cdk-drag-preview');
            if (preview) {
              const samplePreview = () => {
                if (!document.body.contains(preview)) {
                  // Preview removed -> drop finished; sample mounted pedal positions for 18 frames
                  let frames = 0;
                  const recordFrame = () => {
                    const positions = Array.from(document.querySelectorAll('#pre-drop-list .pedal-node')).map(el => ({
                      title: el.querySelector('.pedal-title')?.textContent?.trim() ?? '',
                      left: el.getBoundingClientRect().left,
                    }));
                    window.__dndMetrics.postDropFrames.push(positions);
                    if (++frames < 18) requestAnimationFrame(recordFrame);
                  };
                  requestAnimationFrame(recordFrame);
                  return;
                }
                if (preview.classList.contains('cdk-drag-animating')) {
                  if (window.__dndMetrics.animatingTransitionDurationMs === 0) {
                    const cs = getComputedStyle(preview);
                    const props = cs.transitionProperty.split(',').map(s => s.trim());
                    const durs = cs.transitionDuration.split(',').map(s => s.trim());
                    const timings = cs.transitionTimingFunction;
                    const idx = props.findIndex(p => p === 'transform' || p === 'all');
                    window.__dndMetrics.animatingTransitionDurationMs = idx >= 0 ? parseMs(durs[idx]) : 0;
                    window.__dndMetrics.animatingTransitionTiming = timings;
                  }
                  const r = preview.getBoundingClientRect();
                  window.__dndMetrics.previewSamples.push({ left: r.left, top: r.top });
                }
                requestAnimationFrame(samplePreview);
              };
              requestAnimationFrame(samplePreview);
            }
          })()
        `);
      },
    });

    await browser.sleep(750);

    const metrics = await browser.evaluate<{
      animatingTransitionDurationMs: number;
      animatingTransitionTiming: string;
      siblingTransitionDurationMs: number;
      previewSamples: Array<{ left: number; top: number }>;
      postDropFrames: Array<Array<{ title: string; left: number }>>;
    }>(`window.__dndMetrics`);

    const after = await getDesktopSnapshot();

    // Order must have swapped
    expect(after.pre[0].title).toBe(second.title);
    expect(after.pre[1].title).toBe(first.title);

    // Sibling glide during drag must be smooth (>= 180ms)
    expect(metrics.siblingTransitionDurationMs).toBeGreaterThanOrEqual(180);

    // Drop settle animation must be enabled & fluid (>= 200ms, not hard-cut 0ms)
    expect(metrics.animatingTransitionDurationMs).toBeGreaterThanOrEqual(200);
    expect(metrics.animatingTransitionDurationMs).toBeLessThanOrEqual(500);
    expect(metrics.previewSamples.length).toBeGreaterThanOrEqual(4);

    // Zero backward fly-back glitch after drop completes!
    expect(metrics.postDropFrames.length).toBeGreaterThanOrEqual(10);
    const baseline = new Map(metrics.postDropFrames[0].map(p => [p.title, p.left]));
    for (const frame of metrics.postDropFrames) {
      for (const item of frame) {
        const startLeft = baseline.get(item.title);
        if (startLeft !== undefined) {
          expect(Math.abs(item.left - startLeft)).toBeLessThanOrEqual(2);
        }
      }
    }
  });

  it('allows dragging an effect into a completely EMPTY Post-Amp section (0 pedals, 0 empty cards)', async () => {
    await ensureAllFourEffectsPresent();
    await moveAllEffectsToPre();

    const before = await getDesktopSnapshot();
    expect(before.post.length).toBe(0);
    expect(before.postEmpty.length).toBe(0);
    expect(before.pre.length).toBe(4);

    // Empty post-drop-list MUST have a real non-zero drop target box to the right of the amp
    expect(before.postListRect).not.toBeNull();
    expect(before.postListRect!.width).toBeGreaterThanOrEqual(100);

    // Pick a non-stomp pedal from Pre-Amp (e.g. Delay, Reverb, or Mod)
    const movable = before.pre.find(p => !p.ariaLabel.startsWith('Stompbox:'));
    expect(movable).toBeDefined();

    const dropX = before.ampRect!.right + 80;
    const dropY = before.ampRect!.cy;

    let enteredPostReceiving = false;
    let placeholderRect: RectBox | null = null;
    await browser.drag(movable!.rect.cx, movable!.rect.cy, dropX, dropY, {
      steps: 18,
      stepDelayMs: 16,
      holdBeforeReleaseMs: 60,
      onBeforeRelease: async () => {
        const res = await browser.evaluate<{ entered: boolean; rect: RectBox | null }>(`
          (() => {
            const ph = document.querySelector('#post-drop-list .cdk-drag-placeholder');
            if (!ph) return { entered: false, rect: null };
            const r = ph.getBoundingClientRect();
            return {
              entered: true,
              rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2 },
            };
          })()
        `);
        enteredPostReceiving = res.entered;
        placeholderRect = res.rect;
      },
    });

    await browser.sleep(500);
    const after = await getDesktopSnapshot();

    expect(enteredPostReceiving).toBe(true);
    expect(placeholderRect).not.toBeNull();
    expect(after.chainScale).toBe(before.chainScale);
    expect(after.post.map(p => p.title)).toContain(movable!.title);
    expect(after.pre.map(p => p.title)).not.toContain(movable!.title);

    // Landed pedal must sit at the exact placeholder position with zero jump on drop!
    const landed = after.post.find(p => p.title === movable!.title)!;
    expect(Math.abs(landed.rect.left - placeholderRect!.left)).toBeLessThanOrEqual(4);
    expect(Math.abs(landed.rect.top - placeholderRect!.top)).toBeLessThanOrEqual(4);
    expect(Math.abs(landed.rect.width - placeholderRect!.width)).toBeLessThanOrEqual(4);
  });

  it('allows dragging an effect into an EMPTY Pre-Amp section and places placeholder before empty + cards', async () => {
    await ensureEmptyPreWithPostEffect();

    const before = await getDesktopSnapshot();
    expect(before.pre.length).toBe(0);
    expect(before.post.length).toBeGreaterThanOrEqual(1);

    const movable = before.post[0];
    // Drag into the open cable space to the LEFT of the amp (even left of + STOMP!)
    const targetX = Math.max(before.trackRect!.left + 40, before.preListRect!.left + 40);
    const targetY = before.ampRect!.cy;

    let placeholderBeforeEmpty = false;
    let placeholderLeft = 0;

    await browser.drag(movable.rect.cx, movable.rect.cy, targetX, targetY, {
      steps: 18,
      stepDelayMs: 16,
      holdBeforeReleaseMs: 60,
      onBeforeRelease: async () => {
        const res = await browser.evaluate<{ ok: boolean; placeholderLeft: number }>(`
          (() => {
            const ph = document.querySelector('#pre-drop-list .cdk-drag-placeholder');
            const empty = document.querySelector('#pre-drop-list .wire-empty-node');
            if (!ph) return { ok: false, placeholderLeft: 0 };
            const phR = ph.getBoundingClientRect();
            const emptyR = empty ? empty.getBoundingClientRect() : null;
            return {
              ok: !emptyR || phR.left < emptyR.left,
              placeholderLeft: phR.left,
            };
          })()
        `);
        placeholderBeforeEmpty = res.ok;
        placeholderLeft = res.placeholderLeft;
      },
    });

    await browser.sleep(500);
    const after = await getDesktopSnapshot();

    expect(placeholderBeforeEmpty).toBe(true);
    expect(after.pre.length).toBe(1);
    expect(after.pre[0].title).toBe(movable.title);
    // Mounted pedal should land right where the placeholder was (no jump across empty + cards!)
    expect(Math.abs(after.pre[0].rect.left - placeholderLeft)).toBeLessThanOrEqual(8);
  });

  it('prevents dropping a Stompbox into Post-Amp and returns it smoothly to Pre-Amp', async () => {
    await ensureAllFourEffectsPresent();
    const before = await getDesktopSnapshot();
    const stomp = before.pre.find(p => p.ariaLabel.startsWith('Stompbox:'));
    expect(stomp).toBeDefined();

    const dropX = before.ampRect!.right + 80;
    const dropY = before.ampRect!.cy;

    let postAccepted = false;
    let prePlaceholderRect: RectBox | null = null;
    await browser.drag(stomp!.rect.cx, stomp!.rect.cy, dropX, dropY, {
      steps: 14,
      stepDelayMs: 16,
      onBeforeRelease: async () => {
        const res = await browser.evaluate<{ postAccepted: boolean; prePlaceholder: RectBox | null }>(`
          (() => {
            const postPh = document.querySelector('#post-drop-list .cdk-drag-placeholder');
            const prePh = document.querySelector('#pre-drop-list .cdk-drag-placeholder');
            const toRect = el => {
              if (!el) return null;
              const r = el.getBoundingClientRect();
              return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
            };
            return { postAccepted: Boolean(postPh), prePlaceholder: toRect(prePh) };
          })()
        `);
        postAccepted = res.postAccepted;
        prePlaceholderRect = res.prePlaceholder;
      },
    });

    await browser.sleep(500);
    const after = await getDesktopSnapshot();

    expect(postAccepted).toBe(false);
    expect(prePlaceholderRect).not.toBeNull();
    expect(after.chainScale).toBe(before.chainScale);
    expect(after.pre.map(p => p.title)).toContain(stomp!.title);
    expect(after.post.map(p => p.title)).toEqual(before.post.map(p => p.title));
    const landedStomp = after.pre.find(p => p.title === stomp!.title)!;
    expect(Math.abs(landedStomp.rect.left - prePlaceholderRect!.left)).toBeLessThanOrEqual(4);
    expect(Math.abs(landedStomp.rect.top - prePlaceholderRect!.top)).toBeLessThanOrEqual(4);
  });

  it('lands at the exact intended slot without jumping when dragging across Pre and Post with multiple effects', async () => {
    await ensureAllFourEffectsPresent();
    await moveAllEffectsToPre();

    // Move first movable effect into Post-Amp via UI drag
    const initial = await getDesktopSnapshot();
    const firstMovable = initial.pre.find(p => !p.ariaLabel.startsWith('Stompbox:'))!;
    await browser.drag(firstMovable.rect.cx, firstMovable.rect.cy, initial.ampRect!.right + 80, initial.ampRect!.cy, {
      steps: 14,
      stepDelayMs: 16,
    });
    await browser.sleep(450);

    // Drag a second non-stomp effect from Pre-Amp into the slot BEFORE the existing Post-Amp pedal
    const mid = await getDesktopSnapshot();
    expect(mid.post.length).toBe(1);
    const secondMovable = mid.pre.find(p => !p.ariaLabel.startsWith('Stompbox:'))!;
    const existingPost = mid.post[0];

    let beforePlaceholderRect: RectBox | null = null;
    await browser.drag(
      secondMovable.rect.cx,
      secondMovable.rect.cy,
      mid.ampRect!.right + 16,
      existingPost.rect.cy,
      {
        steps: 18,
        stepDelayMs: 16,
        holdBeforeReleaseMs: 80,
        onBeforeRelease: async () => {
          beforePlaceholderRect = await browser.evaluate<RectBox | null>(`
            (() => {
              const ph = document.querySelector('#post-drop-list .cdk-drag-placeholder');
              if (!ph) return null;
              const r = ph.getBoundingClientRect();
              return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
            })()
          `);
        },
      },
    );

    await browser.sleep(500);
    const afterFirstInsert = await getDesktopSnapshot();

    expect(beforePlaceholderRect).not.toBeNull();
    expect(afterFirstInsert.chainScale).toBe(mid.chainScale);
    expect(afterFirstInsert.post.length).toBe(2);
    expect(afterFirstInsert.post[0].title).toBe(secondMovable.title);
    expect(afterFirstInsert.post[1].title).toBe(existingPost.title);
    expect(Math.abs(afterFirstInsert.post[0].rect.left - beforePlaceholderRect!.left)).toBeLessThanOrEqual(4);
    expect(Math.abs(afterFirstInsert.post[0].rect.top - beforePlaceholderRect!.top)).toBeLessThanOrEqual(4);

    // Now drag the third non-stomp effect from Pre-Amp to AFTER the last Post-Amp pedal (append)
    const thirdMovable = afterFirstInsert.pre.find(p => !p.ariaLabel.startsWith('Stompbox:'))!;
    const lastPost = afterFirstInsert.post[afterFirstInsert.post.length - 1];

    let afterPlaceholderRect: RectBox | null = null;
    await browser.drag(
      thirdMovable.rect.cx,
      thirdMovable.rect.cy,
      lastPost.rect.right + 16,
      lastPost.rect.cy,
      {
        steps: 18,
        stepDelayMs: 16,
        holdBeforeReleaseMs: 80,
        onBeforeRelease: async () => {
          afterPlaceholderRect = await browser.evaluate<RectBox | null>(`
            (() => {
              const ph = document.querySelector('#post-drop-list .cdk-drag-placeholder');
              if (!ph) return null;
              const r = ph.getBoundingClientRect();
              return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
            })()
          `);
        },
      },
    );

    await browser.sleep(500);
    const afterAppend = await getDesktopSnapshot();

    expect(afterPlaceholderRect).not.toBeNull();
    expect(afterAppend.chainScale).toBe(afterFirstInsert.chainScale);
    expect(afterAppend.post.length).toBe(3);
    expect(afterAppend.post[2].title).toBe(thirdMovable.title);
    expect(Math.abs(afterAppend.post[2].rect.left - afterPlaceholderRect!.left)).toBeLessThanOrEqual(4);
    expect(Math.abs(afterAppend.post[2].rect.top - afterPlaceholderRect!.top)).toBeLessThanOrEqual(4);
  });

  it('supports fluid vertical drag and dropping into empty Pre/Post sections on Mobile', async () => {
    await ensureAllFourEffectsPresent();
    await moveAllEffectsToPre();

    await browser.setViewport(390, 844, true);
    await browser.waitFor(`document.querySelector('.mobile-chain-track')`);
    await browser.sleep(120);

    const before = await getMobileSnapshot();
    expect(before.pre.length).toBe(4);
    expect(before.post.length).toBe(0);
    expect(before.postListRect).not.toBeNull();
    expect(before.postListRect!.height).toBeGreaterThanOrEqual(44);

    // Find a non-stomp effect in Pre-Amp
    const movable = before.pre.find(r => !r.subtitle.startsWith('Stompbox'));
    expect(movable).toBeDefined();

    let mobileSiblingTransitionMs = 0;
    let enteredMobilePost = false;

    await browser.drag(
      movable!.handleRect.cx,
      movable!.handleRect.cy,
      before.postListRect!.cx,
      before.postListRect!.cy,
      {
        steps: 18,
        stepDelayMs: 16,
        holdBeforeReleaseMs: 60,
        onAfterStart: async () => {
          await browser.waitFor(`document.querySelector('#mobile-pre-drop-list.cdk-drop-list-dragging')`, 2000, 16);
          mobileSiblingTransitionMs = await browser.evaluate<number>(`
            (() => {
              const parseMs = val => !val ? 0 : val.endsWith('ms') ? parseFloat(val) : parseFloat(val) * 1000;
              const sibling = document.querySelector('#mobile-pre-drop-list .mobile-chain-row:not(.cdk-drag-placeholder)');
              if (!sibling) return 0;
              const cs = getComputedStyle(sibling);
              const props = cs.transitionProperty.split(',').map(s => s.trim());
              const durs = cs.transitionDuration.split(',').map(s => s.trim());
              const idx = props.findIndex(p => p === 'transform' || p === 'all');
              return idx >= 0 ? parseMs(durs[idx]) : 0;
            })()
          `);
        },
        onBeforeRelease: async () => {
          enteredMobilePost = await browser.evaluate<boolean>(`
            Boolean(document.querySelector('#mobile-post-drop-list .cdk-drag-placeholder'))
          `);
        },
      },
    );

    await browser.sleep(500);
    const after = await getMobileSnapshot();

    expect(mobileSiblingTransitionMs).toBeGreaterThanOrEqual(180);
    expect(enteredMobilePost).toBe(true);
    expect(after.post.map(r => r.title)).toContain(movable!.title);
    expect(after.pre.map(r => r.title)).not.toContain(movable!.title);
  });
});
