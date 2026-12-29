import test from 'node:test';
import assert from 'node:assert/strict';
import { __internals } from '../src/index.js';

const { replaceLocationRefs } = __internals;

test('rewrites bare location aliases and other members into the proxy location', () => {
  assert.equal(replaceLocationRefs("var a=location; a.replace('/search?q=x');"), "var a=__wpLocation; a.replace('/search?q=x');");
  assert.equal(replaceLocationRefs('go(location);'), 'go(__wpLocation);');
  assert.equal(replaceLocationRefs('return location;'), 'return __wpLocation;');
  assert.equal(replaceLocationRefs('location.reload();'), '__wpLocation.reload();');
  assert.equal(replaceLocationRefs('var o=location.origin;'), 'var o=__wpLocation.origin;');
  assert.equal(replaceLocationRefs('window.parent.location.href'), '__wpLocation.href');
  assert.equal(replaceLocationRefs('parent.location.reload()'), '__wpLocation.reload()');
  assert.equal(replaceLocationRefs('top.location.assign(u)'), '__wpLocation.assign(u)');
});

test('keeps existing rewrites and never touches obj.location', () => {
  assert.equal(replaceLocationRefs("location.href='/x'"), "__wpLocation.href='/x'");
  assert.equal(replaceLocationRefs('window.location.href'), 'window.__wpLocation.href');
  assert.equal(replaceLocationRefs('obj.location.href'), 'obj.location.href');
  assert.equal(replaceLocationRefs('location = "/x"'), '__wpLocation = "/x"');
});
