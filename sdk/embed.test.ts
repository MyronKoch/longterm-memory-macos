import { describe, it, expect, afterEach } from 'bun:test';
import { embed, embedTimeoutMs, DEFAULT_EMBED_TIMEOUT_MS } from './embed';

const vector = Array.from({ length: 768 }, (_, i) => i / 768);

/** A stand-in embedding service that answers after `delayMs`, like a model loading cold. */
function slowServer(delayMs: number) {
  return Bun.serve({
    port: 0,
    async fetch() {
      await Bun.sleep(delayMs);
      return Response.json({ data: [{ embedding: vector }] });
    },
  });
}

const saved = { url: process.env.LTM_EMBED_URL, timeout: process.env.LTM_EMBED_TIMEOUT_MS };
afterEach(() => {
  if (saved.url === undefined) delete process.env.LTM_EMBED_URL; else process.env.LTM_EMBED_URL = saved.url;
  if (saved.timeout === undefined) delete process.env.LTM_EMBED_TIMEOUT_MS; else process.env.LTM_EMBED_TIMEOUT_MS = saved.timeout;
});

describe('embedding timeout', () => {
  it('defaults to 20 s and ignores nonsense values', () => {
    delete process.env.LTM_EMBED_TIMEOUT_MS;
    expect(embedTimeoutMs()).toBe(DEFAULT_EMBED_TIMEOUT_MS);
    expect(DEFAULT_EMBED_TIMEOUT_MS).toBe(20000);
    process.env.LTM_EMBED_TIMEOUT_MS = 'soon';
    expect(embedTimeoutMs()).toBe(DEFAULT_EMBED_TIMEOUT_MS);
    process.env.LTM_EMBED_TIMEOUT_MS = '50';
    expect(embedTimeoutMs()).toBe(DEFAULT_EMBED_TIMEOUT_MS);
  });

  it('waits for a slow (cold-loading) model within the limit', async () => {
    const s = slowServer(1500);
    process.env.LTM_EMBED_URL = `http://127.0.0.1:${s.port}/v1/embeddings`;
    process.env.LTM_EMBED_TIMEOUT_MS = '4000';
    const v = await embed('cold start');
    s.stop(true);
    expect(v?.length).toBe(768);
  });

  it('gives up on an answer slower than the limit', async () => {
    const s = slowServer(2500);
    process.env.LTM_EMBED_URL = `http://127.0.0.1:${s.port}/v1/embeddings`;
    process.env.LTM_EMBED_TIMEOUT_MS = '1000';
    const t0 = Date.now();
    const v = await embed('too slow');
    s.stop(true);
    expect(v).toBeNull();
    expect(Date.now() - t0).toBeLessThan(2400);
  });

  it('fails at once, not after the timeout, when nothing is listening', async () => {
    process.env.LTM_EMBED_URL = 'http://127.0.0.1:9/v1/embeddings';
    delete process.env.LTM_EMBED_TIMEOUT_MS; // the full 20 s default
    const t0 = Date.now();
    const v = await embed('nobody home');
    expect(v).toBeNull();
    expect(Date.now() - t0).toBeLessThan(2000);
  });
});
