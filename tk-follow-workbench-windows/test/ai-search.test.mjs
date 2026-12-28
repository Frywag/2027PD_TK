import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createAiSearch,
  cleanAndDedupLeads,
  isBlockedDomain,
  resolveSeedUrls,
  buildSearchQueries,
} from '../src/providers/ai-search.mjs';

test('Domain blacklist blocks marketplaces and fashion magazines while allowing DTC brands', () => {
  assert.equal(isBlockedDomain('https://www.revolve.com/dresses'), true);
  assert.equal(isBlockedDomain('vogue.com'), true);
  assert.equal(isBlockedDomain('amazon.com'), true);
  assert.equal(isBlockedDomain('shopdoen.com'), false);
  assert.equal(isBlockedDomain('https://www.misalosangeles.com/collections/dresses'), false);
});

test('cleanAndDedupLeads merges cross-engine duplicates and excludes library/blocked domains', () => {
  const { leads, stats } = cleanAndDedupLeads([
    { name: 'Revolve', domain: 'revolve.com', source: 'tavily' },
    { name: 'Vogue', domain: 'vogue.com', source: 'exa' },
    { name: 'Reformation', domain: 'thereformation.com', source: 'perplexity' },
    { name: 'MISA Los Angeles', domain: 'https://www.misalosangeles.com', source: 'tavily', note: 'LA boho resort' },
    { name: 'MISA Los Angeles', domain: 'misalosangeles.com', source: 'exa', priceGuess: 425, audience: '度假 × 度假旅行' },
    { name: 'MISA Los Angeles', domain: 'www.misalosangeles.com', source: 'perplexity', note: '洛杉矶轻奢度假印花连衣裙品牌' },
    { name: 'Posse', domain: 'theposse.com', source: 'exa' },
  ], {
    excludeKeys: new Set(['thereformation.com']),
    excludeNames: new Set(['reformation']),
  });

  assert.equal(stats.blocked, 2);
  assert.equal(stats.existed, 1);
  assert.equal(stats.deduped, 2);
  assert.equal(leads.length, 2);
  // Multi-engine hit should sort first and preserve all 3 sources
  assert.equal(leads[0].key, 'misalosangeles.com');
  assert.deepEqual(leads[0].sources, ['tavily', 'exa', 'perplexity']);
  assert.equal(leads[0].priceGuess, 425);
  assert.equal(leads[0].audience, '度假 × 度假旅行');
  assert.equal(leads[1].key, 'theposse.com');
});

test('resolveSeedUrls falls back to top library brands when seedInput is blank', () => {
  const lib = [
    { name: 'Reformation', url: 'https://www.thereformation.com', medianPrice: 278, status: 'target' },
    { name: 'CheapExcluded', url: 'https://cheap.com', medianPrice: 999, status: 'excluded' },
    { name: 'Doen', url: 'https://www.shopdoen.com', medianPrice: 348, status: 'candidate' },
  ];
  const autoSeeds = resolveSeedUrls('', lib, 2);
  assert.deepEqual(autoSeeds.map((s) => s.key), ['shopdoen.com', 'thereformation.com']);

  const explicit = resolveSeedUrls('Reformation, misalosangeles.com', lib, 3);
  assert.deepEqual(explicit.map((s) => s.key), ['thereformation.com', 'misalosangeles.com']);
  assert.ok(buildSearchQueries({ category: 'dresses', query: 'linen resort', seedBrands: explicit }).length >= 3);
});

test('createAiSearch runs Tavily + Exa (Find Similar & Search) + Perplexity + Ark + Bocha and merges cleanly', async () => {
  const calls = [];
  const fakeFetch = async (url, init) => {
    const body = JSON.parse(init.body || '{}');
    calls.push({ url, body });
    if (url.includes('tavily.com')) {
      return new Response(JSON.stringify({
        answer: 'Independent brands include MISA Los Angeles and Rhode.',
        results: [
          { title: 'Best Dress Brands', url: 'https://www.whowhatwear.com/best-dresses', content: 'Check out MISA Los Angeles and Posse.' },
          { title: 'MISA Los Angeles', url: 'https://www.misalosangeles.com', content: 'Bohemian resort dresses' },
        ],
      }), { status: 200 });
    }
    if (url.includes('exa.ai/findSimilar')) {
      return new Response(JSON.stringify({
        results: [
          { title: 'MISA Los Angeles Official', url: 'https://www.misalosangeles.com/collections/dresses', text: 'Resort dresses' },
          { title: 'Faithfull the Brand', url: 'https://www.faithfullthebrand.com', text: 'Handmade resortwear' },
        ],
      }), { status: 200 });
    }
    if (url.includes('exa.ai/search')) {
      return new Response(JSON.stringify({
        results: [
          { title: 'Nordstrom Dresses', url: 'https://www.nordstrom.com/dresses', text: 'Department store' },
        ],
      }), { status: 200 });
    }
    if (url.includes('perplexity.ai')) {
      return new Response(JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify({
              brands: [
                { name: 'Faithfull the Brand', domain: 'www.faithfullthebrand.com', ageMin: 24, ageMax: 40, priceGuess: 229, reason: '澳洲度假亚麻裙' },
                { name: 'Hill House Home', domain: 'www.hillhousehome.com', ageMin: 25, ageMax: 42, priceGuess: 198, reason: '招牌缩褶 Nap Dress' },
              ],
            }),
          },
        }],
      }), { status: 200 });
    }
    if (url.includes('/responses')) {
      return new Response(JSON.stringify({
        output_text: JSON.stringify({
          brands: [
            { name: 'Hill House Home', domain: 'hillhousehome.com', priceGuess: 198, reason: '豆包联网验证：经典缩褶连衣裙' },
            { name: 'Stine Goya', domain: 'stinegoya.com', priceGuess: 310, reason: '哥本哈根彩色印花裙' },
          ],
        }),
      }), { status: 200 });
    }
    if (url.includes('bochaai.com')) {
      return new Response(JSON.stringify({
        data: { webPages: { value: [{ name: 'Tuckernuck', url: 'https://tnuck.com', summary: 'Classic US women dresses' }] } },
      }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };

  const fakeLlm = {
    configured: true,
    async chat() {
      return {
        json: {
          brands: [
            { name: 'MISA Los Angeles', domain: 'www.misalosangeles.com', priceGuess: 425, reason: '洛杉矶度假波西米亚连衣裙', engine: 'tavily' },
            { name: 'Tuckernuck', domain: 'tnuck.com', priceGuess: 228, reason: '美国经典轻奢连衣裙独立站', engine: 'bocha' },
            { name: 'Revolve', domain: 'www.revolve.com', priceGuess: 200, reason: '应被黑名单过滤', engine: 'tavily' },
          ],
        },
      };
    },
  };

  const ai = createAiSearch({
    tavily: { apiKey: 'tv-test' },
    exa: { apiKey: 'ex-test' },
    perplexity: { apiKey: 'px-test', model: 'sonar' },
    ark: { apiKey: 'ark-test', model: 'doubao-seed-1-6', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3' },
    bocha: { apiKey: 'bc-test' },
  }, { fetchImpl: fakeFetch });

  assert.equal(ai.status().tavily, true);
  assert.equal(ai.status().exa, true);
  assert.equal(ai.status().online_llm, true);

  const res = await ai.discoverBrands({
    engines: ['tavily', 'exa', 'online_llm'],
    category: 'dresses',
    threshold: 180,
    query: 'resort linen dress',
    seedInput: 'shopdoen.com',
    llm: fakeLlm,
  });

  // Verify all 5 external endpoints were invoked
  assert.ok(calls.some((c) => c.url.includes('tavily.com')));
  assert.ok(calls.some((c) => c.url.includes('exa.ai/findSimilar')));
  assert.ok(calls.some((c) => c.url.includes('exa.ai/search')));
  assert.ok(calls.some((c) => c.url.includes('perplexity.ai')));
  assert.ok(calls.some((c) => c.url.includes('/responses')));
  assert.ok(calls.some((c) => c.url.includes('bochaai.com')));

  const keys = res.leads.map((l) => l.key);
  assert.ok(keys.includes('misalosangeles.com'));
  assert.ok(keys.includes('faithfullthebrand.com'));
  assert.ok(keys.includes('hillhousehome.com'));
  assert.ok(keys.includes('stinegoya.com'));
  assert.ok(keys.includes('tnuck.com'));
  // Blocked retailers/media must be gone
  assert.ok(!keys.includes('revolve.com'));
  assert.ok(!keys.includes('nordstrom.com'));
  assert.ok(!keys.includes('whowhatwear.com'));

  // Cross-engine dedup check: Hill House Home hit by both Perplexity and Ark
  const hhh = res.leads.find((l) => l.key === 'hillhousehome.com');
  assert.deepEqual(hhh.sources.sort(), ['ark', 'perplexity']);
});
