import { it } from 'node:test';
import assert from 'node:assert/strict';
import { TOOL_SCHEMAS } from '../src/tools.js';

// Its own file: zod caches the result of the `new Function` test on the first validation.
it('validating arguments never calls new Function (Manifest V3 CSP)', () => {
  const original = globalThis.Function;
  let calls = 0;
  globalThis.Function = new Proxy(original, {
    construct(target, args) {
      calls += 1;
      return Reflect.construct(target, args) as object;
    },
  });
  try {
    const parsed = TOOL_SCHEMAS.chrome_dom_action.parse({ actions: [{ action: 'click', ref: 'd1' }] });
    assert.equal(parsed.actions[0]!.button, 'left');
    assert.equal(TOOL_SCHEMAS.chrome_open_tab.safeParse({ url: 1 }).success, false);
  } finally {
    globalThis.Function = original;
  }
  assert.equal(calls, 0);
});
