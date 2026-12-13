import { expect } from '@jest/globals';

/**
 * `toSatisfy(predicate)` passes when the predicate returns true for the
 * received value. Useful with `.rejects` to assert on the error's class and
 * several properties at once.
 */
expect.extend({
  toSatisfy(received: unknown, predicate: (value: unknown) => boolean) {
    const pass = predicate(received);

    return {
      pass,
      message: () =>
        `expected ${this.utils.printReceived(received)} ${
          pass ? 'not ' : ''
        }to satisfy the predicate`,
    };
  },
});

declare module 'expect' {
  interface Matchers<R> {
    toSatisfy(predicate: (value: any) => boolean): R;
  }
}
