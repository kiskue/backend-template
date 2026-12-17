import { expect, it } from 'vitest';
import { z } from 'zod';
import { defineTestRoute, unitApp } from '../../support/http.js';

type Address = [method: 'get' | 'post', path: `/${string}`];
const route = ([method, path]: Address) =>
  defineTestRoute({
    method,
    path,
    summary: path,
    tag: 'Test',
    access: 'public',
    response: z.null(),
    handler: () => ({ data: null }),
  });
const start = (...addresses: Address[]) => unitApp({ versions: [{ name: 'v1', routes: addresses.map(route) }] });

it.each<[first: Address[1], second: Address[1]]>([
  ['/orders', '/orders'],
  ['/orders/:id', '/orders/open'],
  ['/orders/:id/items', '/orders/:orderId/items'],
])('stops when %s would answer instead of %s', (first, second) => {
  expect(() => start(['get', first], ['get', second])).toThrow(
    `GET ${second} never gets a request, because GET ${first} comes first and fits it too`,
  );
});

it('accepts addresses that only look alike', () => {
  const looksAlike: Address[] = [
    ['get', '/orders/open'],
    ['get', '/orders/:id'],
    ['post', '/orders/:id'],
    ['get', '/orders/:id/items'],
    ['get', '/orders'],
  ];
  expect(() => start(...looksAlike)).not.toThrow();
});
