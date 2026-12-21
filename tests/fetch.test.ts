import assert from 'node:assert/strict';
import test from 'node:test';
import { allowedUrl, publicAddress } from '../src/tools/fetch.ts';

const hosts = ['docs.example', 'other.example'] as const;

test('allows exact HTTPS hosts and normalizes default port and fragments', () => {
  const url = allowedUrl('https://docs.example:443/a/b?q=1#private', hosts);
  assert.equal(url.href, 'https://docs.example/a/b?q=1');
  assert.equal(allowedUrl('https://docs.example/', hosts).hostname, 'docs.example');
});

test('resolves relative redirects against the base and removes fragments', () => {
  const base = new URL('https://docs.example/dir/page?old=1');
  assert.equal(allowedUrl('../next#section', hosts, base).href, 'https://docs.example/next');
  assert.equal(allowedUrl('?new=2#section', hosts, base).href, 'https://docs.example/dir/page?new=2');
});

test('rejects unlisted hosts, subdomains, credentials, ports, schemes, and long URLs', () => {
  const rejected = [
    'https://foreign.example/page',
    'https://sub.docs.example/page',
    'https://docs.example.foreign.example/page',
    'https://user@docs.example/page',
    'https://user:secret@docs.example/page',
    'http://docs.example/page',
    'ftp://docs.example/page',
    'https://docs.example:8443/page',
    `https://docs.example/${'x'.repeat(2048)}`,
    'https://[not-an-ip]/page',
    'not a url',
  ];
  for (const raw of rejected) assert.throws(() => allowedUrl(raw, hosts), raw);
});

test('rejects a relative redirect that rebases to a foreign host', () => {
  const base = new URL('https://docs.example/start');
  assert.throws(() => allowedUrl('https://foreign.example/landing', hosts, base));
  assert.throws(() => allowedUrl('//foreign.example/landing', hosts, base));
});

test('accepts known public IPv4 and global IPv6 addresses', () => {
  for (const address of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111', '2001:4860:4860::8888']) {
    assert.equal(publicAddress(address), true, address);
  }
});

test('rejects private, special, reserved, and mapped IP addresses', () => {
  const rejected = [
    '0.0.0.0', '127.0.0.1', '10.0.0.1', '172.16.0.1', '192.168.1.1',
    '169.254.1.1', '169.254.169.254', '168.63.129.16', '100.64.0.1', '224.0.0.1', '255.255.255.255',
    '192.0.2.1', '198.51.100.1', '203.0.113.1',
    '::', '::1', 'fe80::1', 'fc00::1', 'ff02::1', '2001:db8::1', '::ffff:8.8.8.8',
  ];
  for (const address of rejected) assert.equal(publicAddress(address), false, address);
  assert.equal(publicAddress('not-an-address'), false);
});
